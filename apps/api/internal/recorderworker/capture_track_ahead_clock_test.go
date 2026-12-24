package recorderworker

import (
	"slices"
	"testing"

	"github.com/pion/rtp"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// aheadFrame is one 20 ms sound: when it was sent, and how loud it is.
type aheadFrame struct {
	sentMS  int64
	level   uint8 // in -dBov, so 127 is silence
	unknown bool  // the packet carries no level
	lost    bool
	lateBy  int // it arrives after this many frames that were sent after it
}

const aheadHeldMS = int64(1000)

// placeAhead gives a microphone's frames to a clock. The network held everything
// from the first second, so the track starts a second too late. It returns where
// each kept frame plays, by its index.
func placeAhead(t *testing.T, frames []aheadFrame) map[int]int64 {
	t.Helper()
	type arrival struct{ frame, after int }
	arrivals := make([]arrival, 0, len(frames))
	for index, frame := range frames {
		if !frame.lost {
			arrivals = append(arrivals, arrival{index, index + frame.lateBy})
		}
	}
	slices.SortStableFunc(arrivals, func(left, right arrival) int { return left.after - right.after })
	clock, placed := &captureTrackClock{}, map[int]int64{}
	for _, next := range arrivals {
		frame := frames[next.frame]
		packet := &rtp.Packet{Header: rtp.Header{SequenceNumber: uint16(next.frame + 1), Timestamp: uint32(frame.sentMS * 48)}, Payload: []byte{0xf8, 0xff, 0xfe}}
		media, _, keep := clock.normalize(packet, captureplane.TrackKindAudio, max(aheadHeldMS, frames[next.after].sentMS), frame.level, !frame.unknown)
		if keep {
			placed[next.frame] = media
		}
	}
	last := int64(-1)
	for index := range frames {
		if at, ok := placed[index]; ok {
			if last >= 0 && at < last+20 {
				t.Fatalf("frame %d plays at %d ms and the one before it at %d ms", index, at, last)
			}
			last = at
		}
	}
	return placed
}

// talk is frames of sound for length, every apart, from start on.
func talk(startMS, lengthMS, apartMS int64, level uint8) []aheadFrame {
	var frames []aheadFrame
	for at := startMS; at < startMS+lengthMS; at += apartMS {
		frames = append(frames, aheadFrame{sentMS: at, level: level})
	}
	return frames
}

func lastLateness(frames []aheadFrame, placed map[int]int64) int64 {
	return placed[len(frames)-1] - frames[len(frames)-1].sentMS
}

// Somebody who never pauses stays late, and every word is there. The same goes for
// a sender that does not say how loud it is.
func TestALateMicrophoneIsNeverMovedAcrossSpeech(t *testing.T) {
	speech := talk(0, 20_000, 20, 30)
	unknown := talk(0, 20_000, 20, 127)
	for index := range unknown {
		unknown[index].unknown = true
	}
	for name, frames := range map[string][]aheadFrame{"speech": speech, "no level": unknown} {
		placed := placeAhead(t, frames)
		if len(placed) != len(frames) || lastLateness(frames, placed) != aheadHeldMS {
			t.Errorf("%s: %d of %d frames are kept and the last is %d ms late, want all of them and %d ms", name, len(placed), len(frames), lastLateness(frames, placed), aheadHeldMS)
		}
	}
}

// A microphone that sends hardly anything in a pause has room there, so it moves
// back and leaves nothing out.
func TestALateMicrophoneMovesBackIntoAPauseThatIsNotSent(t *testing.T) {
	frames := slices.Concat(talk(0, 5_000, 20, 30), talk(5_000, 4_000, 400, 127), talk(9_000, 3_000, 20, 30))
	placed := placeAhead(t, frames)
	if len(placed) != len(frames) || lastLateness(frames, placed) != 0 {
		t.Fatalf("%d of %d frames are kept and the last is %d ms late, want all of them in place", len(placed), len(frames), lastLateness(frames, placed))
	}
}

// A pause that is sent gives up its quiet frames, but not its first ones, and no
// more than the microphone was late.
func TestALateMicrophoneLeavesOutQuietFramesOnly(t *testing.T) {
	frames := slices.Concat(talk(0, 5_000, 20, 30), talk(5_000, 3_000, 20, 90), talk(8_000, 3_000, 20, 30))
	placed := placeAhead(t, frames)
	for index, frame := range frames {
		if _, kept := placed[index]; !kept && (frame.level < captureQuietLevel || frame.sentMS < 5_000+(captureQuietPackets-1)*20) {
			t.Fatalf("the frame at %d ms is left out", frame.sentMS)
		}
	}
	if left := int64(len(frames)-len(placed)) * 20; left != aheadHeldMS || lastLateness(frames, placed) != 0 {
		t.Fatalf("%d ms are left out and the last frame is %d ms late, want %d and none", left, lastLateness(frames, placed), aheadHeldMS)
	}
}

// Lost packets leave a hole that looks like a pause. One of them may still come, so
// the microphone does not move into it.
func TestALateMicrophoneKeepsTheRoomOfAPacketThatIsMissing(t *testing.T) {
	frames := talk(0, 12_000, 20, 30)
	for index := 300; index < 310; index++ {
		frames[index].lost = index != 305
		frames[index].lateBy = 8
	}
	placed := placeAhead(t, frames)
	if len(placed) != len(frames)-9 || lastLateness(frames, placed) != aheadHeldMS {
		t.Fatalf("%d frames are kept and the last is %d ms late, want %d and %d ms", len(placed), lastLateness(frames, placed), len(frames)-9, aheadHeldMS)
	}
	if late := placed[305] - frames[305].sentMS; late != aheadHeldMS {
		t.Fatalf("the packet that came late is %d ms late, want %d like its neighbours", late, aheadHeldMS)
	}
}
