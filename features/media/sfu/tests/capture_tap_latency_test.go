package tests

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

type tapLatencySendLog struct {
	mu   sync.Mutex
	sent map[uint16]time.Time
}
type tapLatencyArrival struct {
	sequence uint16
	at       time.Time
}
type tapLatencyReceiveLog struct {
	mu       sync.Mutex
	arrivals []tapLatencyArrival
}
type tapLatencyPublication struct {
	peer        *peer
	stopSending context.CancelFunc
	senders     sync.WaitGroup
}

func (l *tapLatencySendLog) mark(sequence uint16, at time.Time) {
	l.mu.Lock()
	l.sent[sequence] = at
	l.mu.Unlock()
}
func (l *tapLatencySendLog) at(sequence uint16) (time.Time, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	at, ok := l.sent[sequence]
	return at, ok
}
func (l *tapLatencyReceiveLog) snapshot() []tapLatencyArrival {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]tapLatencyArrival(nil), l.arrivals...)
}

func measuredTapPayload(kind byte, index int, size int) []byte {
	payload := make([]byte, size)
	copy(payload, []byte{0x10, kind, byte(index >> 8), byte(index)})
	for i := 4; i < size; i++ {
		payload[i] = byte(i*31 + index)
	}
	return payload
}
func measuredTapSend(ctx context.Context, track *webrtc.TrackLocalStaticRTP, kind byte, payloadType uint8, pps, payloadBytes int, clock uint32, timing *tapLatencySendLog, done *sync.WaitGroup) {
	done.Go(func() {
		interval := time.Second / time.Duration(pps)
		timer := time.NewTimer(interval)
		defer timer.Stop()
		next := time.Now().Add(interval)
		sequence := uint16(1000)
		timestamp := uint32(0)
		tick := clock / uint32(pps)
		for index := 0; ; index++ {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
			}
			packet := &rtp.Packet{Header: rtp.Header{Version: 2, PayloadType: payloadType, SequenceNumber: sequence, Timestamp: timestamp, Marker: true}, Payload: measuredTapPayload(kind, index, payloadBytes)}
			if err := track.WriteRTP(packet); err != nil {
				return
			}
			if timing != nil {
				timing.mark(sequence, time.Now())
			}
			sequence++
			timestamp += tick
			next = next.Add(interval)
			timer.Reset(time.Until(next))
		}
	})
}

func publishMeasuredTapClass(t *testing.T, svc *service, conn string, scope protocol.Scope, timing *tapLatencySendLog) *tapLatencyPublication {
	t.Helper()
	alice := newPeer(t)
	type source struct {
		name        string
		kind        byte
		source      string
		mime        string
		payloadType uint8
		pps         int
		payloadSize int
		clock       uint32
		timing      *tapLatencySendLog
	}
	sources := []source{
		{"camera", 'v', "camera", webrtc.MimeTypeVP8, 96, 163, 1150, 90000, timing},
		{"screen", 's', "screen", webrtc.MimeTypeVP8, 96, 210, 160, 90000, nil},
		{"mic0", '0', "microphone", webrtc.MimeTypeOpus, 111, 50, 80, 48000, nil},
		{"mic1", '1', "microphone", webrtc.MimeTypeOpus, 111, 50, 80, 48000, nil},
		{"mic2", '2', "microphone", webrtc.MimeTypeOpus, 111, 50, 80, 48000, nil},
	}
	tracks := make([]*webrtc.TrackLocalStaticRTP, 0, len(sources))
	for _, spec := range sources {
		channels := uint16(0)
		if spec.mime == webrtc.MimeTypeOpus {
			channels = 2
		}
		track, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: spec.mime, ClockRate: spec.clock, Channels: channels}, spec.name, scope.ParticipantID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := alice.pc.AddTrack(track); err != nil {
			t.Fatal(err)
		}
		tracks = append(tracks, track)
	}
	offer, err := alice.pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	pushOffer := alice.complete(t, offer)
	requested := make([]protocol.Track, 0, len(sources))
	for index, track := range tracks {
		requested = append(requested, protocol.Track{Location: protocol.LocationLocal, Mid: alice.mid(t, track), TrackName: sources[index].name, Source: sources[index].source})
	}
	var pushed protocol.TracksResponse
	svc.mustCall(t, "/v1/sessions/"+conn+"/tracks", protocol.TracksRequest{OperationID: op(), Scope: scope, SessionDescription: &pushOffer, Tracks: requested}, &pushed)
	if pushed.SessionDescription == nil || len(pushed.TrackErrors) != 0 {
		t.Fatalf("measured push response: %+v", pushed)
	}
	if err := alice.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: pushed.SessionDescription.SDP}); err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	pub := &tapLatencyPublication{peer: alice, stopSending: stop}
	for index, track := range tracks {
		spec := sources[index]
		measuredTapSend(ctx, track, spec.kind, spec.payloadType, spec.pps, spec.payloadSize, spec.clock, spec.timing, &pub.senders)
	}
	t.Cleanup(func() { stop(); pub.senders.Wait() })
	return pub
}

func collectMeasuredTapCamera(p *peer) *tapLatencyReceiveLog {
	log := &tapLatencyReceiveLog{}
	p.pc.OnTrack(func(remote *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		go func() {
			for {
				packet, _, err := remote.ReadRTP()
				if err != nil {
					return
				}
				if remote.Kind() == webrtc.RTPCodecTypeVideo {
					log.mu.Lock()
					log.arrivals = append(log.arrivals, tapLatencyArrival{sequence: packet.SequenceNumber, at: time.Now()})
					log.mu.Unlock()
				}
			}
		}()
	})
	return log
}

func subscribeMeasuredTapCamera(t *testing.T, svc *service, listener *peer, conn string, scope protocol.Scope, publisherConn string) {
	t.Helper()
	var pulled protocol.TracksResponse
	svc.mustCall(t, "/v1/sessions/"+conn+"/tracks", protocol.TracksRequest{OperationID: op(), Scope: scope,
		Tracks: []protocol.Track{{Location: protocol.LocationRemote, SessionID: publisherConn, TrackName: "camera", Simulcast: &protocol.Simulcast{PreferredRID: "h", PriorityOrdering: "none", RIDNotAvailable: "asciibetical"}}},
	}, &pulled)
	if pulled.SessionDescription == nil || len(pulled.Tracks) != 1 || len(pulled.TrackErrors) != 0 {
		t.Fatalf("measured pull response: %+v", pulled)
	}
	if err := listener.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: pulled.SessionDescription.SDP}); err != nil {
		t.Fatal(err)
	}
	answer, err := listener.pc.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	answerSDP := listener.complete(t, answer)
	svc.mustCall(t, "/v1/sessions/"+conn+"/renegotiate", protocol.RenegotiateRequest{OperationID: op(), Scope: scope, SessionDescription: answerSDP}, nil)
}
