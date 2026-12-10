package recorderworker

import (
	"context"
	"errors"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/pion"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

type tapTestSignaling struct{ calls atomic.Int64 }

func (s *tapTestSignaling) Execute(context.Context, capturesignaling.ExecuteRequest) (capturesignaling.Execution, error) {
	s.calls.Add(1)
	return capturesignaling.Execution{}, errors.New("a tap capture sent capture signaling")
}

// tapTestPlans is the control plane's plan long poll: the current plan for a
// caller behind it, otherwise the next plan the test publishes or no change.
type tapTestPlans struct {
	next    chan captureplan.Plan
	mu      sync.Mutex
	current captureplan.Plan
}

func (p *tapTestPlans) WaitForPlan(ctx context.Context, input captureplan.WaitInput) (captureplan.Plan, error) {
	timeout := time.After(50 * time.Millisecond)
	for {
		p.mu.Lock()
		current := p.current
		p.mu.Unlock()
		if current.Revision() > input.AfterRevision {
			return current, nil
		}
		select {
		case plan := <-p.next:
			p.mu.Lock()
			p.current = plan
			p.mu.Unlock()
		case <-ctx.Done():
			return captureplan.Plan{}, ctx.Err()
		case <-timeout:
			return captureplan.Plan{}, captureplan.ErrWaitTimeout
		}
	}
}

// TestCaptureAttemptOverLocalTapRecordsWithoutWebRTC runs recorder-capture's
// tap mode end to end: the factory opens the SFU's tap socket instead of a
// Pion peer, the tap coordinator turns plans into starts and releases with no
// capture signaling, a publisher leaving mid-recording does not end the
// attempt, and the committed recording_bundle.v3 objects carry every packet's
// RFC 6464 level into the direct Ogg/Opus transcript builder.
func TestCaptureAttemptOverLocalTapRecordsWithoutWebRTC(t *testing.T) {
	now := time.Now().UTC()
	sfu := startTapTestSFU(t)
	signaling := &tapTestSignaling{}
	plans := &tapTestPlans{next: make(chan captureplan.Plan, 4)}
	storage := &captureTestStorage{key: bytesOf(0x24)}
	lifecycle := &captureTestLifecycle{}
	factory, err := NewPionCaptureAttemptFactory(PionCaptureAttemptFactoryConfig{
		Signaling: signaling, Plans: plans, Keys: storage, Objects: storage, Bundles: storage, Lifecycle: lifecycle,
		NewPeer: func(pion.Config) (CapturePeer, error) {
			t.Error("tap mode created a WebRTC peer")
			return nil, errors.New("no WebRTC in tap mode")
		},
		CaptureTapPath: sfu.path,
	})
	if err != nil {
		t.Fatal(err)
	}
	claim := tapTestClaim(t, now)
	created, err := factory.NewCaptureAttempt(t.Context(), claim)
	if err != nil {
		t.Fatal(err)
	}
	attempt := created.(*PionCaptureAttempt)
	authority := captureplan.PlanAuthority{
		PlanHandle: attempt.authority.PlanHandle, TenantID: attempt.authority.TenantID, SpaceID: attempt.authority.SpaceID, EpisodeID: attempt.authority.EpisodeID,
		RecordingID: attempt.authority.RecordingID, JobID: attempt.authority.JobID, AttemptCount: attempt.authority.AttemptCount,
		FencingGeneration: attempt.authority.FencingGeneration, CaptureEpoch: attempt.authority.CaptureEpoch, EnvelopeDigest: attempt.authority.EnvelopeDigest,
	}
	alice := capturePlanWatchPulledTrack(t, "0", "alice")
	bob := capturePlanWatchPulledTrack(t, "1", "bob")
	bob.ParticipantID = captureTestID(t, "99999999-9999-4999-8999-999999999999")
	plans.next <- capturePlanWatchPlan(t, authority, 1, now, captureplan.StopStateRunning, alice, bob)

	done := make(chan error, 1)
	go func() { done <- attempt.Run(context.Background()) }()
	waitTapTest(t, done, "both tracks started", func() bool { started, _, _ := sfu.record(); return len(started) == 2 })
	time.Sleep(300 * time.Millisecond)
	sfu.leave(captureTapID, bob.OwnerReference.String(), bob.TrackReference.String())
	time.Sleep(300 * time.Millisecond)
	plans.next <- capturePlanWatchPlan(t, authority, 2, now, captureplan.StopStateRunning, alice)
	waitTapTest(t, done, "bob released", func() bool { _, released, _ := sfu.record(); return len(released) == 1 })
	time.Sleep(300 * time.Millisecond)
	plans.next <- capturePlanWatchPlan(t, authority, 3, now, captureplan.StopStateRequested, alice)
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("tap capture ended with %v, want a clean stop", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("tap capture did not stop")
	}

	// Closing the tap ends the SFU's connection. The Stop frame itself can be
	// lost: an SFU write that fails on the closed socket closes the connection
	// before its reader reaches the Stop, and the SFU ends the tap either way.
	// LocalTapPeer's own tests prove Close writes the Stop.
	select {
	case <-sfu.done:
	case <-time.After(5 * time.Second):
		t.Fatal("the SFU connection outlived the capture attempt")
	}
	started, released, stops := sfu.record()
	if calls := signaling.calls.Load(); calls != 0 {
		t.Fatalf("tap capture sent %d capture signaling commands, want 0", calls)
	}
	if !slices.Equal(released, []string{bob.TrackReference.String()}) || stops > 1 || len(started) != 2 {
		t.Fatalf("tap saw started %v released %v stops %d; want both started, bob released, at most one stop", started, released, stops)
	}
	if len(lifecycle.ready) == 0 || len(lifecycle.stopped) != 1 {
		t.Fatalf("lifecycle ready %d stopped %d", len(lifecycle.ready), len(lifecycle.stopped))
	}
	checkTapTestBundles(t, storage, alice)
}

// checkTapTestBundles decrypts every committed object and feeds Alice's
// packets, in capture order, to the transcript builder.
func checkTapTestBundles(t *testing.T, storage *captureTestStorage, alice captureplane.PulledCaptureTrack) {
	t.Helper()
	storage.mu.Lock()
	uploads := slices.Clone(storage.uploadHistory)
	storage.mu.Unlock()
	if len(uploads) == 0 {
		t.Fatal("tap capture committed no bundle")
	}
	var builder *OpusTranscriptBundleSourceBuilder
	var batches []OpusTranscriptBatch
	packets := 0
	for _, upload := range uploads {
		bundle, err := recordingbundle.Decrypt(storage.key, upload.Body)
		if err != nil {
			t.Fatal(err)
		}
		if bundle.Version != recordingbundle.VersionV3 {
			t.Fatalf("bundle version %q, want %q", bundle.Version, recordingbundle.VersionV3)
		}
		carries := false
		for _, fragment := range bundle.Fragments {
			if fragment.Track.TrackID != alice.TrackReference.String() {
				continue
			}
			carries = true
			if builder == nil {
				builder = NewOpusTranscriptBundleSourceBuilder(fragment.Track, func(batch OpusTranscriptBatch) error { batches = append(batches, batch); return nil })
			}
			for _, packet := range fragment.Packets {
				if !packet.HasAudioLevel || packet.AudioLevel != 30 {
					t.Fatalf("stored packet %d lost its RFC 6464 level: present=%t level=%d", packet.SequenceNumber, packet.HasAudioLevel, packet.AudioLevel)
				}
				packets++
			}
		}
		if carries {
			if err := builder.AddBundle(bundle); err != nil {
				t.Fatal(err)
			}
		}
	}
	if builder == nil || packets < 100 {
		t.Fatalf("bundles carried %d of alice's levelled packets, want at least 100", packets)
	}
	if _, err := builder.Close(); err != nil {
		t.Fatal(err)
	}
	if len(batches) == 0 || len(batches[0].Audio) == 0 {
		t.Fatalf("transcript builder produced %d batches from tap-captured speech", len(batches))
	}
}

func tapTestClaim(t *testing.T, now time.Time) ClaimResult {
	t.Helper()
	job := recordingpipeline.Job{
		ID: captureTestID(t, "66666666-6666-4666-8666-666666666666"), TenantID: captureTestID(t, "22222222-2222-4222-8222-222222222222"),
		EpisodeID: captureTestID(t, "44444444-4444-4444-8444-444444444444"), RecordingID: captureTestID(t, "55555555-5555-4555-8555-555555555555"),
		Kind: recordingpipeline.JobKindCapture, AttemptCount: 1, AttemptLimit: 3, FencingGeneration: 1,
	}
	claimID := captureTestID(t, "77777777-7777-4777-8777-777777777777")
	authority, err := recordingpipeline.NewRecorderJobAuthority(job, recordingpipeline.ClaimFacts{
		SpaceID: captureTestID(t, "33333333-3333-4333-8333-333333333333"), PolicySnapshotVersion: recordingpipeline.SupportedPolicySnapshotVersion,
		HardDeadline: now.Add(time.Hour), CaptureEpoch: 2, BundleSchemaVersion: recordingpipeline.DirectOpusRecordingBundleSchema,
	}, claimID, now)
	if err != nil {
		t.Fatal(err)
	}
	return ClaimResult{ClaimRequestID: claimID, Envelope: authority.Envelope, EnvelopeDigest: authority.EnvelopeDigest, LeaseOwner: "worker", LeaseToken: "lease", LeaseExpiresAt: now.Add(30 * time.Minute)}
}

func waitTapTest(t *testing.T, done <-chan error, what string, ready func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ready() {
		select {
		case err := <-done:
			t.Fatalf("tap capture ended with %v before %s", err, what)
		case <-time.After(10 * time.Millisecond):
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}
