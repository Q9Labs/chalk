package recorderworker

import (
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingdecode"
)

// An outage that the worker has no room for costs pictures and no sound, and one that it has room for costs nothing,
// also when the next one follows at once. Either way sound and pictures are in step afterwards.
func TestAnOutageCostsPicturesAndNoSound(t *testing.T) {
	t.Parallel()
	for name, outage := range map[string]struct {
		away  time.Duration
		times int
		lost  bool // some of the pictures
	}{
		"longer than there is room for": {away: 4 * time.Second, times: 1, lost: true},
		"again and again":               {away: 800 * time.Millisecond, times: 5},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			camera := capturePlanWatchPulledTrack(t, "1", "camera")
			camera.Source, camera.Kind = captureplane.TrackSourceCamera, captureplane.TrackKindVideo
			capture := startHeldCaptureIn(t, sizedCaptureRoom(500_000), camera) // room for two seconds of both
			for range outage.times {
				capture.storage.away.Store(true)
				capture.plans.away.Store(true)
				time.Sleep(outage.away)
				capture.storage.away.Store(false)
				capture.plans.away.Store(false)
				time.Sleep(outage.away)
			}
			capture.publish(t, 2, captureplan.StopStateRequested)
			capture.waitDone(t)

			capture.wantUnbroken(t, int(outage.away/tapTestPacketInterval)*outage.times)
			pictures := capture.saved(t, camera)
			if lost := wantPicturesInStep(t, pictures); (lost > 0) != outage.lost {
				t.Fatalf("the recording has %d packets of the camera and lost %d", len(pictures), lost)
			}
		})
	}
}

// wantPicturesInStep fails unless every picture is as long after the first as it was sent, and those after a gap start
// with a keyframe. It returns how many packets are missing.
func wantPicturesInStep(t *testing.T, saved []recordingbundle.RTPPacket) (lost uint64) {
	t.Helper()
	for i := 1; i < len(saved); i++ {
		sent := saved[i].ExtendedSequenceNumber - saved[0].ExtendedSequenceNumber
		if at := uint64(saved[i].Timestamp - saved[0].Timestamp); at != sent*450 {
			t.Fatalf("picture %d is at %d in the recording, want %d", sent, at, sent*450)
		}
		missing := saved[i].ExtendedSequenceNumber - saved[i-1].ExtendedSequenceNumber - 1
		if missing > 0 && !recordingdecode.StartsKeyFrame("vp8", saved[i].Payload) {
			t.Fatalf("picture %d follows a gap and refers to a picture that the recording does not have", sent)
		}
		lost += missing
	}
	return lost
}
