package recorderworker

import (
	"io"
	"log/slog"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

const (
	// localTapQueuePackets bounds one track's unread packets: 3 s of a 300
	// packet a second picture and 20 s of sound. Readers start as soon as a track
	// is bound, so it only has to cover a slow bundle upload or plan request.
	localTapQueuePackets = 1024
	// localTapQueueBytes bounds one class's unread packets, so twelve stalled
	// classes hold 72 MiB beside a full call server.
	localTapQueueBytes = 6 << 20
	// localTapSoundReserve is the end of that bound only sound may use.
	localTapSoundReserve = 512 << 10
	// localTapArrivalAhead and localTapArrivalAge are how far an arrival stamp may
	// lie from the recorder's clock. The SFU runs on the same machine and hands a
	// packet over within its 20 ms flush.
	localTapArrivalAhead = 50 * time.Millisecond
	localTapArrivalAge   = 10 * time.Second
	localTapLossReport   = time.Second
	localTapClockReport  = time.Second
)

// localTapLoss counts packets that never reached the Recording since the last
// report. The peer read goroutine owns it.
type localTapLoss struct {
	since time.Time
	queue uint64
	sfu   uint64
}

func (t *localTapTrack) FirstPacketAt() time.Time {
	if at := t.firstPacketAt.Load(); at != 0 {
		return time.Unix(0, at)
	}
	return time.Time{}
}

// arrival is when the SFU received the packet. A stamp that cannot be true is
// replaced by the time the packet reached the recorder's socket, and logged.
func (t *localTapTrack) arrival(unixNano int64, now time.Time) time.Time {
	at := time.Unix(0, unixNano)
	if unixNano > 0 && at.Sub(now) <= localTapArrivalAhead && now.Sub(at) <= localTapArrivalAge {
		return at
	}
	if !t.arrivalWarned {
		t.arrivalWarned = true
		slog.Warn("the call server stamped a packet with an impossible arrival time; using the time it reached the recorder",
			"event", "recording.capture_tap_arrival_invalid", "mid", t.capture.MID.String(), "kind", string(t.capture.Kind), "source", string(t.capture.Source),
			"arrival_unix_ns", unixNano, "off_ms", at.Sub(now).Milliseconds())
	}
	return now
}

// accept queues one packet for the track's reader, or counts it as lost.
func (t *localTapTrack) accept(media protocol.CaptureTapMedia, now time.Time) {
	arrivedAt := t.arrival(media.ArrivalUnixNano, now)
	if t.loss.queue+t.loss.sfu == 0 {
		t.loss.since = arrivedAt
	}
	t.loss.sfu += uint64(media.DroppedSinceLast)
	if t.enqueue(media, arrivedAt) {
		if t.firstPacketAt.CompareAndSwap(0, arrivedAt.UnixNano()) {
			close(t.startedCh)
		}
		t.reportClock(media, arrivedAt)
	} else {
		t.loss.queue++
		t.peer.receiverDropped.Add(1)
	}
	if arrivedAt.Sub(t.loss.since) >= localTapLossReport {
		t.reportLoss()
	}
}

func (t *localTapTrack) enqueue(media protocol.CaptureTapMedia, arrivedAt time.Time) bool {
	if len(media.Payload) > protocol.CaptureTapMaxRTPPayload || len(t.queue) == cap(t.queue) {
		return false
	}
	limit := int64(localTapQueueBytes)
	if media.Flags&protocol.CaptureTapMediaHasAudioLevel == 0 && t.selector.Kind != protocol.CaptureTapKindAudio {
		limit -= localTapSoundReserve
	}
	size := int64(localTapBufferSize(len(media.Payload)))
	if t.peer.queuedBytes.Add(size) > limit {
		t.peer.queuedBytes.Add(-size)
		return false
	}
	packet, buffer := t.peer.pool.packet(media)
	t.releaseMu.Lock()
	t.releases[packet] = buffer
	t.releaseMu.Unlock()
	// The peer read goroutine is the queue's only sender, so the room checked
	// above is still there.
	t.queue <- localTapPacket{packet: packet, arrivedAt: arrivedAt}
	if t.retired.Load() {
		t.discardQueue()
	}
	return true
}

// retire gives a released track's unread packets back, so they stop counting
// against the class. The peer read goroutine may be queueing one more packet: it
// checks retired after that, so one of the two discards it.
func (t *localTapTrack) retire() {
	t.retired.Store(true)
	t.discardQueue()
}

func (t *localTapTrack) discardQueue() {
	for {
		select {
		case item := <-t.queue:
			t.ReleaseRTP(item.packet)
		default:
			return
		}
	}
}

// reportLoss says in the log what the Recording lost. The lost packets' sequence
// numbers stay missing in the bundle, which the decoder turns into a packet_loss
// gap on the track.
func (t *localTapTrack) reportLoss() {
	if t.loss.queue+t.loss.sfu == 0 {
		return
	}
	slog.Warn("the local capture tap lost packets; the Recording has a gap there",
		"event", "recording.capture_tap_lost_packets", "mid", t.capture.MID.String(), "kind", string(t.capture.Kind), "source", string(t.capture.Source),
		"recorder_dropped", t.loss.queue, "sfu_dropped", t.loss.sfu, "since", t.loss.since.UTC())
	t.loss = localTapLoss{}
}

// reportClock pairs a packet's arrival with its RTP time once a second. A
// WebRTC capture gets the same pairs from the SFU as RTCP sender reports. They
// let the track clock see a sender whose RTP clock stood still, such as a phone
// that takes a call; the tap carries no RTCP, so its arrivals stand in.
func (t *localTapTrack) reportClock(media protocol.CaptureTapMedia, arrivedAt time.Time) {
	if arrivedAt.Sub(t.clockReportedAt) < localTapClockReport {
		return
	}
	t.clockReportedAt = arrivedAt
	select {
	case t.reports <- &rtcp.SenderReport{SSRC: media.SSRC, NTPTime: captureNTPTime(arrivedAt), RTPTime: media.Timestamp}:
	default:
	}
}

func (t *localTapTrack) SetRTCPReadDeadline(at time.Time) error {
	t.reportDeadline.Store(at.UnixNano())
	return nil
}

func (t *localTapTrack) ReadRTCP() ([]rtcp.Packet, interceptor.Attributes, error) {
	timer := time.NewTimer(time.Until(time.Unix(0, t.reportDeadline.Load())))
	defer timer.Stop()
	select {
	case report := <-t.reports:
		return []rtcp.Packet{report}, nil, nil
	case <-t.done:
		return nil, nil, io.EOF
	case <-timer.C:
		return nil, nil, localTapTimeoutError{}
	}
}
