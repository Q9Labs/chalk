package recorderworker

import (
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// trackAheadCalls runs a test over both transports. Every track is negotiated
// from the start and sends when the test starts it.
func trackAheadCalls(t *testing.T, call func(t *testing.T, rig *tapTimingRig, tracks []captureplane.PulledCaptureTrack, sends []*tapTimingPublication)) {
	names := []string{"alice-microphone", "bob-microphone", "bob-camera", "bob-screen"}
	newTracks := func(t *testing.T) []captureplane.PulledCaptureTrack {
		tracks := make([]captureplane.PulledCaptureTrack, len(names))
		for index, name := range names {
			tracks[index] = tapTimingTrack(t, string(rune('0'+index)), name)
		}
		return tracks
	}
	t.Run("webrtc", func(t *testing.T) {
		t.Parallel()
		tracks := newTracks(t)
		rig, sends := startWebRTCTimingRig(t, tracks...)
		rig.plan(captureplan.StopStateRunning, tracks...)
		rig.run()
		call(t, rig, tracks, sends)
	})
	t.Run("tap", func(t *testing.T) {
		t.Parallel()
		tracks := newTracks(t)
		rig := startTapTimingRig(t, CaptureAttemptConfig{})
		rig.plan(captureplan.StopStateRunning, tracks...)
		rig.run()
		rig.awaitStart(tracks...)
		sends := make([]*tapTimingPublication, len(tracks))
		for index, track := range tracks {
			sends[index] = rig.announce(track)
		}
		call(t, rig, tracks, sends)
	})
}

// report logs where each track ends up, second by second.
func reportTrackAhead(t *testing.T, stored map[string][]tapTimingPacket, tracks []captureplane.PulledCaptureTrack, from time.Time) {
	t.Helper()
	for _, track := range tracks {
		var line []time.Duration
		next := time.Duration(0)
		for _, packet := range stored[track.TrackReference.String()] {
			if at := packet.sent.Sub(from); at >= next {
				line = append(line, packet.late.Round(10*time.Millisecond))
				next = at.Truncate(time.Second) + time.Second
			}
		}
		t.Logf("%-24s %4d packets, plays late by %v", track.TrackReference, len(stored[track.TrackReference.String()]), line)
	}
}

func TestTrackWhoseFirstPacketsComeLate(t *testing.T) {
	trackAheadCalls(t, func(t *testing.T, rig *tapTimingRig, tracks []captureplane.PulledCaptureTrack, sends []*tapTimingPublication) {
		sends[0].start()
		time.Sleep(500 * time.Millisecond)
		from := time.Now()
		for _, send := range sends[1:] {
			send.queued = 2 * time.Second
			send.start()
		}
		time.Sleep(8 * time.Second)
		for _, send := range sends {
			send.end()
		}
		reportTrackAhead(t, rig.finish(tracks...), tracks, from)
	})
}

func TestTrackWhoseSenderClockJumpsAhead(t *testing.T) {
	trackAheadCalls(t, func(t *testing.T, rig *tapTimingRig, tracks []captureplane.PulledCaptureTrack, sends []*tapTimingPublication) {
		from := time.Now()
		for _, send := range sends {
			send.start()
		}
		time.Sleep(2 * time.Second)
		for _, send := range sends[1:] {
			send.end()
			send.frozen = -5 * time.Second
			send.resume()
		}
		time.Sleep(8 * time.Second)
		for _, send := range sends {
			send.end()
		}
		reportTrackAhead(t, rig.finish(tracks...), tracks, from)
	})
}
