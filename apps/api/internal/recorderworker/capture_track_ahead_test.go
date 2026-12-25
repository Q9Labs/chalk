package recorderworker

import (
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// trackAheadCall runs a call of twelve seconds over both transports. Alice's
// microphone is the control. Bob's microphone, camera and screen are held up by
// the network as delay says, or their clocks jump. Bob speaks for one second and
// is quiet for the next.
func trackAheadCall(t *testing.T, disturb func(bob []*tapTimingPublication)) {
	names := []string{"alice-microphone", "bob-microphone", "bob-camera", "bob-screen"}
	run := func(t *testing.T, rig *tapTimingRig, tracks []captureplane.PulledCaptureTrack, sends []*tapTimingPublication) {
		for _, microphone := range sends[:2] {
			microphone.speaks = func(at time.Duration) bool { return at%(2*time.Second) < time.Second }
		}
		began := time.Now()
		disturb(sends[1:])
		for _, send := range sends {
			if send.startedAt.IsZero() {
				send.start()
			}
		}
		time.Sleep(time.Until(began.Add(trackAheadCallLength)))
		for _, send := range sends {
			send.end()
		}
		stored := rig.finish(tracks...)
		for index, track := range tracks {
			rig.checkSettled(stored[track.TrackReference.String()], sends[index], began)
		}
	}
	t.Run("webrtc", func(t *testing.T) {
		t.Parallel()
		tracks := trackAheadTracks(t, names)
		rig, sends := startWebRTCTimingRig(t, tracks...)
		rig.plan(captureplan.StopStateRunning, tracks...)
		rig.run()
		run(t, rig, tracks, sends)
	})
	t.Run("tap", func(t *testing.T) {
		t.Parallel()
		tracks := trackAheadTracks(t, names)
		rig := startTapTimingRig(t, CaptureAttemptConfig{})
		rig.plan(captureplan.StopStateRunning, tracks...)
		rig.run()
		rig.awaitStart(tracks...)
		sends := make([]*tapTimingPublication, len(tracks))
		for index, track := range tracks {
			sends[index] = rig.announce(track)
		}
		run(t, rig, tracks, sends)
	})
}

const (
	trackAheadCallLength = 22 * time.Second
	// trackAheadSettled is the end of the call in which everybody must be in place.
	trackAheadSettled = 3 * time.Second
)

func trackAheadTracks(t *testing.T, names []string) []captureplane.PulledCaptureTrack {
	tracks := make([]captureplane.PulledCaptureTrack, len(names))
	for index, name := range names {
		tracks[index] = tapTimingTrack(t, string(rune('0'+index)), name)
	}
	return tracks
}

// checkSettled fails unless the track ends in place, no speech is missing and no
// two sounds share a moment.
func (r *tapTimingRig) checkSettled(packets []tapTimingPacket, sends *tapTimingPublication, began time.Time) {
	r.t.Helper()
	name, speech := sends.track.TrackReference, 0
	var late []time.Duration
	for index, packet := range packets {
		at := packet.sent.Sub(began)
		if int(at/time.Second) >= len(late) {
			late = append(late, packet.late.Round(10*time.Millisecond))
		}
		if at >= trackAheadCallLength-trackAheadSettled && packet.late.Abs() > time.Duration(captureAheadThresholdMS)*time.Millisecond {
			r.t.Errorf("%s: packet %d, sent %v into the call, still plays %v from its true time", name, packet.sequence, at.Round(time.Millisecond), packet.late.Round(time.Millisecond))
			break
		}
		if sends.speaks == nil {
			continue
		}
		if sends.speaks(packet.sent.Sub(sends.startedAt)) {
			speech++
		}
		if index > 0 {
			previous := packets[index-1]
			if apart := packet.sent.Add(packet.late).Sub(previous.sent.Add(previous.late)); apart < 19*time.Millisecond {
				r.t.Errorf("%s: packets %d and %d are only %v apart", name, previous.sequence, packet.sequence, apart)
				break
			}
		}
	}
	if speech < sends.speech {
		r.t.Errorf("%s: %d of %d packets of speech are missing", name, sends.speech-speech, sends.speech)
	}
	r.t.Logf("%-24s %4d of %4d packets, late by %v", name, len(packets), r.sent[name.String()], late)
}

// The network holds everything Bob sends in his first two seconds, so his first
// packets arrive late and every later one on time.
func TestTrackWhoseFirstPacketsComeLateIsMovedBack(t *testing.T) {
	t.Parallel()
	trackAheadCall(t, func(bob []*tapTimingPublication) {
		time.Sleep(500 * time.Millisecond)
		for _, send := range bob {
			send.delay = func(at time.Duration) time.Duration { return max(0, 2*time.Second-at) }
			send.start()
		}
	})
}

// Bob's RTP clocks jump two seconds ahead by themselves.
func TestTrackWhoseSenderClockJumpsAheadIsMovedBack(t *testing.T) {
	t.Parallel()
	trackAheadCall(t, func(bob []*tapTimingPublication) {
		for _, send := range bob {
			send.start()
		}
		time.Sleep(2 * time.Second)
		for _, send := range bob {
			send.end()
			send.frozen = -2 * time.Second
			send.resume()
		}
	})
}

// A queue on Bob's uplink delays him by 1.5 seconds for ten seconds. To the
// recorder that looks like a clock that stood still, until the queue drains.
func TestTrackDelayedByAnUplinkQueueIsMovedBack(t *testing.T) {
	t.Parallel()
	trackAheadCall(t, func(bob []*tapTimingPublication) {
		for _, send := range bob {
			send.delay = func(at time.Duration) time.Duration {
				if at >= 2*time.Second && at < 12*time.Second {
					return 1500 * time.Millisecond
				}
				return 0
			}
			send.start()
		}
	})
}
