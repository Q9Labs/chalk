package recorderworker

import (
	"log/slog"

	"github.com/pion/rtp"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

const (
	// captureAheadThresholdMS is how far a track may play later than its packets
	// arrive. No packet arrives before its own moment, so anything more means the
	// track sits too late: its first packets were held up, or the sender's RTP
	// clock jumped.
	captureAheadThresholdMS = int64(250)
	// captureAheadSqueeze is how much faster than time a picture track passes the
	// stretch it already filled, once it has moved back.
	captureAheadSqueeze = 64
	// captureQuietLevel is the loudest RFC 6464 level, in -dBov, that counts as a
	// pause. The SFU counts 50 and louder as speech and room noise sits near 70.
	captureQuietLevel = 60
	// captureQuietPackets is how many quiet packets in a row make a pause, so the
	// soft end of a word stays.
	captureQuietPackets = 10
)

// captureTrackAhead is what a track knows about playing too late.
type captureTrackAhead struct {
	// ms is how far a microphone still has to move back.
	ms int64
	// largestMS is the furthest the track was ever ahead of its arrivals.
	largestMS    int64
	logged       bool
	quietPackets int
	packetTicks  int64
	sequence     uint64
}

// measureAhead runs once a second with the smallest arrival lag of the last two
// seconds. Pictures move back at once. Two sounds cannot share a moment, so a
// microphone moves back in its pauses.
func (c *captureTrackClock) measureAhead(kind captureplane.TrackKind, ticks int64, sequence uint64) {
	ahead := c.correctionMS - min(c.previousArrivalMinMS, c.arrivalWindowMinMS)
	if ahead < captureAheadThresholdMS {
		if c.ahead.ms > 0 {
			c.ahead.ms = max(ahead, 0)
		}
		return
	}
	c.ahead.largestMS = max(c.ahead.largestMS, ahead)
	if kind == captureplane.TrackKindAudio {
		c.ahead.ms = ahead
		return
	}
	rate := captureClockRate(kind)
	c.moveBack(ahead, ticks, sequence, c.position(ticks, rate))
}

// moveBack places the track earlier from ticks on, but never before filled, where
// the stored media ends. The sender reports count from here on, because they
// cannot see why the track was late.
func (c *captureTrackClock) moveBack(milliseconds, ticks int64, sequence uint64, filled int64) {
	c.correctionMS -= milliseconds
	c.corrections = append(c.corrections, captureClockCorrection{ticks: ticks, sequence: sequence, milliseconds: c.correctionMS, filled: filled})
	c.pendingCorrectionMS = c.correctionMS
	c.reportOriginMS = c.correctionMS
	c.reportBaseNTP = c.reportLastNTP
	c.reportTicks, c.reportFloorMS, c.candidateNTP = 0, 0, 0
}

// absorb moves a late microphone back within a pause, and reports whether to
// leave this packet out. A stretch with no sound gives its room away; in a pause
// that is still sent, quiet packets are left out.
func (c *captureTrackClock) absorb(packet *rtp.Packet, level uint8, hasLevel bool, advance, ticks int64, sequence uint64, rate int64) bool {
	follows := sequence == c.ahead.sequence+1
	c.ahead.sequence = max(c.ahead.sequence, sequence)
	if !follows || !hasLevel || level&0x7f < captureQuietLevel {
		c.ahead.quietPackets = 0 // a missing packet may be a word
	} else {
		c.ahead.quietPackets++
	}
	if advance <= 0 {
		return false // a late packet says nothing about the newest one's length
	}
	previousTicks := c.ahead.packetTicks
	c.ahead.packetTicks = int64(1) << 32
	if samples, err := recordingbundle.OpusPacketSamples(packet.Payload); err == nil {
		c.ahead.packetTicks = int64(samples)
	}
	// Room that a missing packet left is not free: the packet may still come.
	if c.ahead.ms <= 0 || !follows {
		return false
	}
	if room := min((advance-previousTicks)*1000/rate, c.ahead.ms); room > 0 {
		c.ahead.ms -= room
		c.moveBack(room, ticks, sequence, c.position(ticks, rate)-room*rate/1000)
		return false
	}
	length := c.ahead.packetTicks * 1000 / rate
	if c.ahead.quietPackets < captureQuietPackets || length > c.ahead.ms || length*rate != c.ahead.packetTicks*1000 {
		return false
	}
	c.ahead.ms -= length
	c.moveBack(length, ticks, sequence, c.position(ticks, rate)-advance)
	return true
}

// reportAhead says once per track that it plays later than it was sent.
func (w *captureBundleWriter) reportAhead(clock *captureTrackClock, track captureplane.PulledCaptureTrack) {
	if clock.ahead.logged || clock.ahead.largestMS == 0 {
		return
	}
	clock.ahead.logged = true
	slog.Warn("a track's media time ran ahead of its packets; moving it back",
		"event", "recording.capture_track_ahead", "mid", track.MID.String(), "kind", string(track.Kind), "source", string(track.Source),
		"ahead_ms", clock.ahead.largestMS)
}

// tracksAhead counts the tracks that ran ahead and the furthest any of them did.
func (w *captureBundleWriter) tracksAhead() (tracks int, largestMS int64) {
	for _, clock := range w.clocks {
		if clock.ahead.largestMS > 0 {
			tracks++
			largestMS = max(largestMS, clock.ahead.largestMS)
		}
	}
	return tracks, largestMS
}
