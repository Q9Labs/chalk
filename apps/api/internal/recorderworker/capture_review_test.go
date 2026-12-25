package recorderworker

import (
	"bytes"
	"context"
	"slices"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

// reviewedCapture records two microphones at 200 packets a second. A question waits as long as the worker asks it to.
type reviewedCapture struct {
	tapTestCapture
	storage    *captureTestStorage
	alice, bob captureplane.PulledCaptureTrack
	done       chan error
}

func startReviewedCapture(t *testing.T) reviewedCapture {
	t.Helper()
	return startReviewedCaptureWith(t, func(*tapTestPlans) {})
}

func startReviewedCaptureWith(t *testing.T, setUp func(*tapTestPlans)) reviewedCapture {
	t.Helper()
	storage := &captureTestStorage{key: bytesOf(0x24)}
	capture := reviewedCapture{
		tapTestCapture: newTapTestCapture(t, storage), storage: storage, done: make(chan error, 1),
		alice: capturePlanWatchPulledTrack(t, "0", "alice"), bob: capturePlanWatchPulledTrack(t, "1", "bob"),
	}
	capture.bob.ParticipantID = captureTestID(t, "99999999-9999-4999-8999-999999999999")
	capture.plans.patient.Store(true)
	setUp(capture.plans)
	capture.change(t, 1, captureplan.StopStateRunning, capture.alice, capture.bob)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel) // a failed test must not leave the capture running, or the SFU waits for it
	go func() { capture.done <- capture.attempt.Run(ctx) }()
	waitTapTest(t, capture.done, "the recording ready", func() bool { return capture.attempt.isReady() })
	return capture
}

func (c reviewedCapture) change(t *testing.T, revision captureplane.PlanRevision, stop captureplan.StopState, tracks ...captureplane.PulledCaptureTrack) {
	t.Helper()
	c.plans.publish(capturePlanWatchPlan(t, c.authority, revision, c.now, stop, tracks...))
}

func (c reviewedCapture) waitDone(t *testing.T) {
	t.Helper()
	select {
	case err := <-c.done:
		if err != nil {
			t.Fatalf("the capture ended with %v, want a clean stop", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the capture did not end")
	}
}

// saved returns the sequence numbers that the recording has of track, in the order it has them.
func (c reviewedCapture) saved(t *testing.T, track captureplane.PulledCaptureTrack) []uint64 {
	t.Helper()
	var saved []uint64
	for _, upload := range c.storage.uploadHistory {
		bundle, err := recordingbundle.Decrypt(c.storage.key, upload.Body)
		if err != nil {
			t.Fatal(err)
		}
		for _, fragment := range bundle.Fragments {
			for _, packet := range fragment.Packets {
				if fragment.Track.TrackID == track.TrackReference.String() {
					saved = append(saved, packet.ExtendedSequenceNumber)
				}
			}
		}
	}
	return saved
}

func wantNoneMissing(t *testing.T, name string, saved []uint64) {
	t.Helper()
	for i := 1; i < len(saved); i++ {
		if saved[i] != saved[i-1]+1 {
			t.Fatalf("the recording lost %s's packets between %d and %d", name, saved[i-1], saved[i])
		}
	}
}

// A muted microphone's client may keep sending, so the packets after the mute must be absent and not only silent.
func TestAMuteKeepsTheSoundBeforeItAndNothingAfter(t *testing.T) {
	t.Parallel()
	const lostBeforeAMute = 200 * time.Millisecond
	for name, test := range map[string]struct {
		slow    time.Duration // how late the answer about the mute is
		away    time.Duration // how long the API is away, with the mute at half of it
		untimed bool          // the API does not say when the mute was
		stop    bool          // the recording stops instead
	}{
		"at once":            {},
		"late answer":        {slow: 600 * time.Millisecond},
		"during an outage":   {away: 2 * time.Second},
		"stop, late answer":  {slow: 600 * time.Millisecond, stop: true},
		"API without a time": {untimed: true, slow: 600 * time.Millisecond},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			capture := startReviewedCapture(t)
			time.Sleep(700 * time.Millisecond)
			capture.plans.slow.Store(int64(test.slow))
			capture.plans.untimed.Store(test.untimed)
			capture.plans.away.Store(test.away > 0)
			time.Sleep(test.away / 2)
			sent := capture.sfu.sent(capture.alice)
			if test.stop {
				capture.change(t, 2, captureplan.StopStateRequested, capture.alice, capture.bob)
			} else {
				capture.change(t, 2, captureplan.StopStateRunning, capture.bob)
			}
			time.Sleep(test.away / 2)
			capture.plans.away.Store(false)
			if !test.stop {
				time.Sleep(time.Second)
				capture.change(t, 3, captureplan.StopStateRequested, capture.bob)
			}
			capture.waitDone(t)

			alice, bob := capture.saved(t, capture.alice), capture.saved(t, capture.bob)
			wantNoneMissing(t, "alice", alice)
			wantNoneMissing(t, "bob", bob)
			if len(alice) == 0 || len(bob) == 0 {
				t.Fatalf("the recording has %d and %d packets, want some of both", len(alice), len(bob))
			}
			last := alice[len(alice)-1]
			// Two packets may arrive between the count and the change.
			if last > sent+2 {
				t.Fatalf("the recording has %d packets sent after the mute", last-sent)
			}
			if lost := time.Duration(sent-min(sent, last)) * tapTestPacketInterval; !test.untimed && lost > lostBeforeAMute {
				t.Fatalf("the recording lost the last %v before the mute, want at most %v", lost, lostBeforeAMute)
			}
		})
	}
}

// The questions about the plan are nearly all that a recording costs the database. At 0.47 ms each, one every three
// seconds is 0.16 ms for a second of recording.
func TestARecordingAsksAboutItsPlanOnceEveryThreeSeconds(t *testing.T) {
	t.Parallel()
	capture := startReviewedCapture(t)
	before := capture.plans.asked()
	time.Sleep(5 * time.Second)
	asked := capture.plans.asked() - before
	sent := capture.sfu.sent(capture.alice)
	capture.change(t, 2, captureplan.StopStateRequested, capture.alice, capture.bob)
	capture.waitDone(t)
	if asked > 3 {
		t.Fatalf("the recording asked %d times in five seconds, want at most three", asked)
	}
	alice := capture.saved(t, capture.alice)
	wantNoneMissing(t, "alice", alice)
	if uint64(len(alice)) < sent*9/10 {
		t.Fatalf("the recording has %d packets of %d", len(alice), sent)
	}
}

func TestMediaIsHeldUntilAnAnswerCoversIt(t *testing.T) {
	alice := capturePlanWatchPulledTrack(t, "0", "alice")
	start := time.Now().UTC()
	at := func(seconds int) time.Time { return start.Add(time.Duration(seconds) * time.Second) }
	id := captureTestID(t, "11111111-1111-4111-8111-111111111111")
	authority := captureplan.PlanAuthority{
		PlanHandle: captureplan.PlanHandle(id.String()), TenantID: id, SpaceID: id, EpisodeID: id, RecordingID: id, JobID: id,
		AttemptCount: 1, FencingGeneration: 1, CaptureEpoch: 1, EnvelopeDigest: bytes.Repeat([]byte{1}, 32),
	}
	with := capturePlanWatchPlan(t, authority, 1, start, captureplan.StopStateRunning, alice)
	without := capturePlanWatchPlan(t, authority, 2, start, captureplan.StopStateRunning)
	again := capturePlanWatchPlan(t, authority, 3, start, captureplan.StopStateRunning, alice)
	attempt := &PionCaptureAttempt{}
	attempt.authority.HardDeadline = at(8)
	track := &captureTestTrack{capture: alice, codec: "opus"}

	type step struct {
		answer capturePlanEvent
		keep   []int // of the media that arrived in the seconds 1 to 9
		wait   []int
	}
	for name, steps := range map[string][]step{
		"no change confirms what came before the question": {
			{answer: capturePlanEvent{unchanged: true, asked: at(3)}, keep: []int{1, 2, 3}, wait: []int{4, 5, 6, 7, 8, 9}},
		},
		"a removed track ends when the API says": {
			{answer: capturePlanEvent{asked: at(4), change: captureplan.Change{Plan: without, Read: time.Second, Ended: map[captureplan.PublicationReference]time.Duration{"publication-0": -2 * time.Second}}}, keep: []int{1, 2}},
		},
		"a removed track without a time ends at the last answer": {
			{answer: capturePlanEvent{unchanged: true, asked: at(3)}, keep: []int{1, 2, 3}, wait: []int{4, 5, 6, 7, 8, 9}},
			{answer: capturePlanEvent{asked: at(5), change: captureplan.Change{Plan: without, Read: time.Second}}},
		},
		"media of a mute is dropped although the track is back": {
			{answer: capturePlanEvent{asked: at(1), change: captureplan.Change{Plan: without}}},
			{answer: capturePlanEvent{asked: at(5), change: captureplan.Change{Plan: again, Read: time.Second}}},
		},
		"nothing is kept past the recording's end": {
			{answer: capturePlanEvent{unchanged: true, asked: at(9)}, keep: []int{1, 2, 3, 4, 5, 6, 7, 8}, wait: []int{9}},
		},
	} {
		t.Run(name, func(t *testing.T) {
			hold := newCaptureHold(nil)
			review := &captureReview{attempt: attempt, hold: hold, plan: with, until: start}
			fill := func() {
				hold.waiting = nil
				for second := 1; second <= 9; second++ {
					hold.waiting = append(hold.waiting, heldMedia{track: track, sequence: uint16(second), at: at(second)})
				}
			}
			seconds := func(held []heldMedia) (found []int) {
				for _, media := range held {
					found = append(found, int(media.sequence))
				}
				return found
			}
			fill()
			for index, step := range steps {
				var kept []heldMedia
				for _, batch := range review.review(step.answer) {
					kept = append(kept, batch.media...)
				}
				if !slices.Equal(seconds(kept), step.keep) || !slices.Equal(seconds(hold.waiting), step.wait) {
					t.Fatalf("answer %d kept %v and holds %v, want %v and %v", index+1, seconds(kept), seconds(hold.waiting), step.keep, step.wait)
				}
				if len(hold.waiting) == 0 {
					fill() // the microphone goes on sending
				}
			}
		})
	}
}
