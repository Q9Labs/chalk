package recorderworker

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtp"
	"github.com/q9labs/chalk/apps/api/internal/adapters/pion"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordercapture"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingobjects"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func TestCaptureTrackClocksShareRecordingOriginWithoutLateTrackCollapse(t *testing.T) {
	audio := new(captureTrackClock)
	video := new(captureTrackClock)
	audioFirst := &rtp.Packet{Header: rtp.Header{Timestamp: 4_000}}
	videoFirst := &rtp.Packet{Header: rtp.Header{Timestamp: 90_000}}

	if media, timestamp := audio.normalize(audioFirst, captureplane.TrackKindAudio, 0); media != 0 || timestamp != 0 {
		t.Fatalf("first audio clock = media %d timestamp %d, want zero", media, timestamp)
	}
	if media, timestamp := video.normalize(videoFirst, captureplane.TrackKindVideo, 500); media != 500 || timestamp != 45_000 {
		t.Fatalf("late video clock = media %d timestamp %d, want recording offset 500/45000", media, timestamp)
	}
	audioNext := &rtp.Packet{Header: rtp.Header{Timestamp: audioFirst.Timestamp + 48_000}}
	if media, timestamp := audio.normalize(audioNext, captureplane.TrackKindAudio, 1_000); media != 1_000 || timestamp != 48_000 {
		t.Fatalf("continued audio clock = media %d timestamp %d, want 1000/48000", media, timestamp)
	}
}

func TestCaptureCodecAllowlistMatchesRecorderEnvelope(t *testing.T) {
	for _, valid := range []struct {
		kind  captureplane.TrackKind
		codec string
	}{{captureplane.TrackKindAudio, "opus"}, {captureplane.TrackKindVideo, "vp8"}, {captureplane.TrackKindVideo, "h264"}} {
		if err := validateCaptureCodec(valid.kind, valid.codec); err != nil {
			t.Fatalf("valid codec %s/%s: %v", valid.kind, valid.codec, err)
		}
	}
	if err := validateCaptureCodec(captureplane.TrackKindVideo, "av1"); !errors.Is(err, ErrInvalidCaptureAttempt) {
		t.Fatalf("unsupported codec error = %v", err)
	}
}

func TestCaptureReadyIsEmittedOnceWithExplicitNoPublisher(t *testing.T) {
	lifecycle := &captureTestLifecycle{}
	attempt := &PionCaptureAttempt{
		authority: recordercapture.AttemptAuthority{RecordingID: captureTestID(t, "55555555-5555-4555-8555-555555555555"), CaptureEpoch: 7, AttemptCount: 2, FencingGeneration: 3},
		lifecycle: lifecycle,
		config:    CaptureAttemptConfig{Now: func() time.Time { return time.Date(2026, 8, 25, 12, 0, 0, 0, time.UTC) }}.normalized(),
	}
	if err := attempt.emitReady(context.Background(), true); err != nil {
		t.Fatalf("emit ready: %v", err)
	}
	if err := attempt.emitReady(context.Background(), false); err != nil {
		t.Fatalf("replay ready: %v", err)
	}
	if len(lifecycle.ready) != 1 || !lifecycle.ready[0].NoPublisher || lifecycle.ready[0].CaptureEpoch != 7 || lifecycle.ready[0].Attempt != 2 {
		t.Fatalf("ready events = %#v", lifecycle.ready)
	}
}

func TestCaptureReaderPropagatesTerminalPeerError(t *testing.T) {
	peer := &captureTestPeer{err: errors.New("peer failed")}
	track := &captureTestTrack{capture: captureplane.PulledCaptureTrack{MID: "0"}, readErr: captureTimeoutError{}}
	events := make(chan captureRuntimeEvent, 1)
	cancel, err := startCaptureReader(context.Background(), peer, "0", track, time.Millisecond, 0, events, time.Time{})
	if err != nil {
		t.Fatalf("start reader: %v", err)
	}
	defer cancel()
	select {
	case event := <-events:
		if !errors.Is(event.err, ErrCapturePeerTerminal) || !errors.Is(event.err, peer.err) {
			t.Fatalf("reader error = %v", event.err)
		}
	case <-time.After(time.Second):
		t.Fatal("reader did not report terminal peer error")
	}
}

func TestCaptureReaderStopWaitsForReadLoopToSettle(t *testing.T) {
	track := &captureBlockingTestTrack{started: make(chan struct{}), release: make(chan struct{})}
	stop, err := startCaptureReader(context.Background(), &captureTestPeer{}, "0", track, time.Second, 0, make(chan captureRuntimeEvent, 1), time.Time{})
	if err != nil {
		t.Fatalf("start reader: %v", err)
	}
	<-track.started
	stopped := make(chan struct{})
	go func() {
		stop()
		close(stopped)
	}()
	select {
	case <-stopped:
		t.Fatal("reader stop returned while ReadRTP was still active")
	case <-time.After(10 * time.Millisecond):
	}
	close(track.release)
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("reader stop did not join the settled read loop")
	}
}

func TestCaptureReaderRequestsBoundedKeyFrameAfterVideoPacketLoss(t *testing.T) {
	tests := []struct {
		name     string
		kind     captureplane.TrackKind
		sequence []uint16
		want     int
	}{
		{name: "video loss", kind: captureplane.TrackKindVideo, sequence: append([]uint16{100}, captureTestSequence(102, 140)...), want: 1},
		{name: "repeated video loss is rate limited", kind: captureplane.TrackKindVideo, sequence: append(append([]uint16{100}, captureTestSequence(102, 120)...), captureTestSequence(122, 140)...), want: 1},
		{name: "video reordering", kind: captureplane.TrackKindVideo, sequence: append([]uint16{100, 102, 101}, captureTestSequence(103, 130)...), want: 0},
		{name: "contiguous video", kind: captureplane.TrackKindVideo, sequence: captureTestSequence(100, 140), want: 0},
		{name: "audio loss", kind: captureplane.TrackKindAudio, sequence: append([]uint16{100}, captureTestSequence(102, 140)...), want: 0},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			peer := &captureTestPeer{}
			track := capturePacketTestTrack(test.kind, test.sequence)
			captureTestReadPackets(t, peer, track, len(test.sequence))
			if got := len(peer.keyFrameRequests); got != test.want {
				t.Fatalf("keyframe requests = %d, want %d", got, test.want)
			}
		})
	}
}

func TestCaptureReaderPropagatesLossKeyFrameRequestError(t *testing.T) {
	requestErr := errors.New("PLI transport failed")
	peer := &captureTestPeer{keyFrameRequestErr: requestErr}
	sequence := append([]uint16{100}, captureTestSequence(102, 118)...)
	track := capturePacketTestTrack(captureplane.TrackKindVideo, sequence)
	events := make(chan captureRuntimeEvent, len(sequence)+1)
	cancel, err := startCaptureReader(context.Background(), peer, "0", track, time.Second, 0, events, time.Time{})
	if err != nil {
		t.Fatalf("start reader: %v", err)
	}
	defer cancel()
	for {
		select {
		case event := <-events:
			if event.err == nil {
				continue
			}
			if !errors.Is(event.err, requestErr) || !strings.Contains(event.err.Error(), "request keyframe after RTP loss for capture MID 0") {
				t.Fatalf("reader error = %v", event.err)
			}
			return
		case <-time.After(time.Second):
			t.Fatal("reader did not report keyframe request error")
		}
	}
}

func TestCaptureVideoLossFeedbackRequestsKeyFramesOnInterval(t *testing.T) {
	feedback := captureVideoLossFeedback{interval: 10 * time.Second}
	started := time.Unix(1_000, 0)
	if feedback.Observe(7, 100, started) {
		t.Fatal("binding packet requested a keyframe")
	}
	if feedback.Observe(7, 101, started.Add(9*time.Second)) {
		t.Fatal("keyframe requested before the interval")
	}
	if !feedback.Observe(7, 102, started.Add(10*time.Second)) {
		t.Fatal("no keyframe requested once the interval passed")
	}
	if feedback.Observe(7, 103, started.Add(11*time.Second)) {
		t.Fatal("interval restarted late")
	}
	if !feedback.Observe(7, 104, started.Add(20*time.Second)) {
		t.Fatal("no keyframe requested on the next interval")
	}
	if feedback.Observe(9, 1, started.Add(21*time.Second)) || feedback.interval != 10*time.Second {
		t.Fatal("a new sender lost the interval or requested at once")
	}
}

func TestCaptureVideoLossFeedbackRequestsPendingLossAfterRateLimit(t *testing.T) {
	var feedback captureVideoLossFeedback
	started := time.Unix(1_000, 0)
	if feedback.Observe(7, 100, started) {
		t.Fatal("first packet requested a keyframe")
	}
	requests := 0
	for _, sequence := range captureTestSequence(102, 117) {
		if feedback.Observe(7, sequence, started) {
			requests++
		}
	}
	if requests != 1 {
		t.Fatalf("first loss requests = %d, want 1", requests)
	}
	for _, sequence := range append([]uint16{118}, captureTestSequence(120, 135)...) {
		if feedback.Observe(7, sequence, started.Add(captureKeyFrameRequestSpacing/2)) {
			t.Fatal("rate-limited second loss requested a keyframe early")
		}
	}
	if !feedback.Observe(7, 136, started.Add(captureKeyFrameRequestSpacing)) {
		t.Fatal("pending loss did not request a keyframe after the rate limit")
	}
	if feedback.Observe(7, 137, started.Add(captureKeyFrameRequestSpacing)) {
		t.Fatal("contiguous packet caused a duplicate keyframe request")
	}
}

func captureTestSequence(first, last uint16) []uint16 {
	sequence := make([]uint16, 0, int(last-first)+1)
	for value := first; value <= last; value++ {
		sequence = append(sequence, value)
	}
	return sequence
}

func capturePacketTestTrack(kind captureplane.TrackKind, sequence []uint16) *captureTestTrack {
	packets := make([]*rtp.Packet, 0, len(sequence))
	for _, value := range sequence {
		packets = append(packets, &rtp.Packet{Header: rtp.Header{SSRC: 7, SequenceNumber: value}})
	}
	return &captureTestTrack{
		capture: captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{Kind: kind}, MID: "0"},
		packets: packets,
		readErr: errors.New("test packets exhausted"),
	}
}

func captureTestReadPackets(t *testing.T, peer *captureTestPeer, track *captureTestTrack, packetCount int) {
	t.Helper()
	events := make(chan captureRuntimeEvent, packetCount+1)
	cancel, err := startCaptureReader(context.Background(), peer, "0", track, time.Second, 0, events, time.Time{})
	if err != nil {
		t.Fatalf("start reader: %v", err)
	}
	defer cancel()
	for range packetCount {
		select {
		case event := <-events:
			if event.err != nil {
				t.Fatalf("read packet: %v", event.err)
			}
		case <-time.After(time.Second):
			t.Fatal("reader did not emit packet")
		}
	}
}

func TestCaptureBundleWriterUploadsAgainWhenTheCommitFindsNoObject(t *testing.T) {
	now := time.Unix(100, 0).UTC()
	storage := newCaptureFinalizeReplayStorage(t, now)
	storage.answerMissingObject = true
	writer := newCaptureFinalizeReplayWriter(t, now, storage)

	uploadCtx, cancelUpload := context.WithCancel(context.Background())
	first := make(chan error, 1)
	go func() { first <- writer.persist(uploadCtx) }()
	select {
	case <-storage.firstUploadStarted:
	case <-time.After(time.Second):
		t.Fatal("first upload did not start")
	}
	cancelUpload()
	if err := <-first; !errors.Is(err, context.Canceled) {
		t.Fatalf("lost upload error = %v", err)
	}
	// A heartbeat renews the lease while the bundle waits; the commit must carry the renewed lease.
	writer.attempt.mu.Lock()
	writer.attempt.lease.Token = "renewed"
	writer.attempt.mu.Unlock()
	if err := writer.persist(context.Background()); err != nil {
		t.Fatalf("resume after a missing object: %v", err)
	}
	if storage.uploadCalls != 2 || storage.commitCalls != 2 || !storage.objectCommitted {
		t.Fatalf("upload/commit calls = %d/%d committed=%v, want the resume to upload again and commit", storage.uploadCalls, storage.commitCalls, storage.objectCommitted)
	}
	if got := storage.commitLeaseTokens; got[len(got)-1] != "renewed" {
		t.Fatalf("commit lease tokens = %v, want the renewed lease", got)
	}
}

func TestCaptureBundleWriterCommitsUploadAcceptedBeforeCanceledResponse(t *testing.T) {
	now := time.Unix(100, 0).UTC()
	storage := newCaptureFinalizeReplayStorage(t, now)
	storage.acceptFirstUpload = true
	writer := newCaptureFinalizeReplayWriter(t, now, storage)

	uploadCtx, cancelUpload := context.WithCancel(context.Background())
	first := make(chan error, 1)
	go func() { first <- writer.persist(uploadCtx) }()
	select {
	case <-storage.firstUploadStarted:
	case <-time.After(time.Second):
		t.Fatal("first upload did not reach the accepted-response boundary")
	}
	cancelUpload()
	if err := <-first; !errors.Is(err, context.Canceled) {
		t.Fatalf("ambiguous upload error = %v", err)
	}
	if err := writer.persist(context.Background()); err != nil {
		t.Fatalf("commit accepted upload: %v", err)
	}
	// The failed call does not commit an upload it cannot vouch for; the resume commits the stored object
	// without sending it again.
	if storage.uploadCalls != 1 || storage.commitCalls != 1 || storage.repository.finalizeCalls != 1 {
		t.Fatalf("upload/commit/finalize calls = %d/%d/%d, want 1/1/1", storage.uploadCalls, storage.commitCalls, storage.repository.finalizeCalls)
	}
}

func newCaptureFinalizeReplayWriter(t *testing.T, now time.Time, storage *captureFinalizeReplayStorage) *captureBundleWriter {
	t.Helper()
	attempt := &PionCaptureAttempt{
		authority: recordercapture.AttemptAuthority{
			TenantID: captureTestID(t, "22222222-2222-4222-8222-222222222222"), EpisodeID: captureTestID(t, "44444444-4444-4444-8444-444444444444"), RecordingID: captureTestID(t, "55555555-5555-4555-8555-555555555555"), JobID: captureTestID(t, "66666666-6666-4666-8666-666666666666"), CaptureEpoch: 1, AttemptCount: 1, FencingGeneration: 1,
			Envelope: recordingpipeline.RecorderJobEnvelope{BundleSchemaVersion: recordingpipeline.RecordingBundleSchema, KeyHandle: "key-handle", ObjectHandle: "77777777-7777-4777-8777-777777777777"}, EnvelopeDigest: bytesOf(0x42),
		},
		lease: capturesignaling.WorkerLease{Owner: "worker", Token: "lease", ExpiresAt: now.Add(time.Minute)},
		keys:  storage, objects: storage, bundles: storage,
		config: CaptureAttemptConfig{Now: func() time.Time { return now }}.normalized(),
	}
	writer := newCaptureBundleWriter(attempt)
	track := &captureTestTrack{capture: captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{TrackReference: "track", OwnerReference: "owner", Kind: captureplane.TrackKindAudio, RequestedLayer: captureplane.TrackLayerAuto}, MID: "0"}, codec: "opus"}
	activateCaptureTestTrack(writer, track, now, 1)
	if err := writer.addPacket(context.Background(), track, &rtp.Packet{Header: rtp.Header{SequenceNumber: 1, Timestamp: 100}, Payload: []byte{1}}, now.Add(time.Millisecond)); err != nil {
		t.Fatalf("add packet: %v", err)
	}
	if err := writer.assembler.Close(recordingbundle.CloseReasonCadence, 1, 1); err != nil {
		t.Fatalf("close assembler: %v", err)
	}
	return writer
}

func TestPionCaptureAttemptFactoryUsesServerEpochExactly(t *testing.T) {
	now := time.Now().UTC()
	tenant := captureTestID(t, "22222222-2222-4222-8222-222222222222")
	space := captureTestID(t, "33333333-3333-4333-8333-333333333333")
	episode := captureTestID(t, "44444444-4444-4444-8444-444444444444")
	recording := captureTestID(t, "55555555-5555-4555-8555-555555555555")
	jobID := captureTestID(t, "66666666-6666-4666-8666-666666666666")
	claimID := captureTestID(t, "77777777-7777-4777-8777-777777777777")
	job := recordingpipeline.Job{ID: jobID, TenantID: tenant, EpisodeID: episode, RecordingID: recording, Kind: recordingpipeline.JobKindCapture, AttemptCount: 1, AttemptLimit: 3, FencingGeneration: 4}
	authority, err := recordingpipeline.NewRecorderJobAuthority(job, recordingpipeline.ClaimFacts{SpaceID: space, PolicySnapshotVersion: recordingpipeline.SupportedPolicySnapshotVersion, HardDeadline: now.Add(time.Hour), CaptureEpoch: 19}, claimID, now)
	if err != nil {
		t.Fatalf("create claim authority: %v", err)
	}
	claim := ClaimResult{ClaimRequestID: claimID, Envelope: authority.Envelope, EnvelopeDigest: authority.EnvelopeDigest, LeaseOwner: "worker", LeaseToken: "lease", LeaseExpiresAt: now.Add(30 * time.Minute)}
	peerEpoch := captureplane.CaptureEpoch(0)
	peer := &captureTestPeer{epoch: 19}
	factory, err := NewPionCaptureAttemptFactory(PionCaptureAttemptFactoryConfig{
		Signaling: &captureTestSignaling{}, Plans: &captureTestPlans{}, Keys: &captureTestStorage{key: make([]byte, 32)}, Objects: &captureTestStorage{}, Bundles: &captureTestStorage{}, Lifecycle: &captureTestLifecycle{},
		NewPeer: func(config pion.Config) (CapturePeer, error) {
			peerEpoch = config.CaptureEpoch
			return peer, nil
		},
	})
	if err != nil {
		t.Fatalf("create attempt factory: %v", err)
	}
	attempt, err := factory.NewCaptureAttempt(context.Background(), claim)
	if err != nil {
		t.Fatalf("create capture attempt: %v", err)
	}
	if peerEpoch != 19 || attempt.(*PionCaptureAttempt).authority.CaptureEpoch != 19 {
		t.Fatalf("factory changed server epoch: peer=%d authority=%d", peerEpoch, attempt.(*PionCaptureAttempt).authority.CaptureEpoch)
	}
}

func TestCaptureAttemptStopClosesProviderBeforePeerAndStoppedCallback(t *testing.T) {
	now := time.UnixMilli(1000).UTC()
	digest := bytesOf(0x42)
	authority := recordercapture.AttemptAuthority{
		Envelope: recordingpipeline.RecorderJobEnvelope{BundleSchemaVersion: recordingpipeline.RecordingBundleSchema, KeyHandle: "key"}, EnvelopeDigest: digest,
		TenantID: captureTestID(t, "22222222-2222-4222-8222-222222222222"), SpaceID: captureTestID(t, "33333333-3333-4333-8333-333333333333"), EpisodeID: captureTestID(t, "44444444-4444-4444-8444-444444444444"), RecordingID: captureTestID(t, "55555555-5555-4555-8555-555555555555"), JobID: captureTestID(t, "66666666-6666-4666-8666-666666666666"),
		PlanHandle: "11111111-1111-4111-8111-111111111111", CaptureEpoch: 4, AttemptCount: 2, FencingGeneration: 3,
	}
	plan, err := captureplan.NewPlan(captureplan.PlanInput{Authority: captureplan.PlanAuthority{PlanHandle: "11111111-1111-4111-8111-111111111111", TenantID: authority.TenantID, SpaceID: authority.SpaceID, EpisodeID: authority.EpisodeID, RecordingID: authority.RecordingID, JobID: authority.JobID, AttemptCount: 2, FencingGeneration: 3, CaptureEpoch: 4, EnvelopeDigest: digest}, Revision: 1, LayoutProfile: captureplan.LayoutProfileComposite720PV1, ParticipantLimit: 10, InputBitrateBPS: 4_000_000, EffectiveDeadline: now.Add(time.Hour), StopState: captureplan.StopStateRequested, StopRequestedAt: now})
	if err != nil {
		t.Fatalf("create stop plan: %v", err)
	}
	order := make([]string, 0, 3)
	peer := &captureTestPeer{epoch: 4, order: &order}
	lifecycle := &captureTestLifecycle{order: &order}
	coordinator := &captureTestCoordinator{order: &order}
	attempt := &PionCaptureAttempt{authority: authority, lease: capturesignaling.WorkerLease{Token: "lease"}, peer: peer, coordinator: coordinator, plans: &captureTestPlanSource{plan: plan}, keys: &captureTestStorage{key: make([]byte, 32)}, objects: &captureTestStorage{}, bundles: &captureTestStorage{}, lifecycle: lifecycle, config: CaptureAttemptConfig{Now: func() time.Time { return now }}.normalized()}
	if err := attempt.Run(context.Background()); err != nil {
		t.Fatalf("run stop attempt: %v", err)
	}
	if got, want := strings.Join(order, ","), "provider,peer,stopped"; got != want {
		t.Fatalf("close order = %q, want %q", got, want)
	}
	if len(coordinator.forces) != 1 || !coordinator.forces[0] {
		t.Fatalf("planned stop close forces = %v, want [true]", coordinator.forces)
	}
}

func TestCaptureAttemptStoppedCallbackRetriesOnlyRetryableFailures(t *testing.T) {
	t.Run("refreshes lease and preserves idempotency facts", func(t *testing.T) {
		now := time.UnixMilli(1000).UTC()
		lifecycle := &captureStoppedSequenceLifecycle{failures: []error{HTTPError{Status: http.StatusServiceUnavailable, Retryable: true}}, firstCall: make(chan struct{}), releaseFirst: make(chan struct{})}
		attempt := captureStoppedTestAttempt(t, now, lifecycle, 2*time.Second)
		done := make(chan error, 1)
		go func() { done <- attempt.Run(context.Background()) }()

		select {
		case <-lifecycle.firstCall:
		case <-time.After(time.Second):
			t.Fatal("first stopped callback did not arrive")
		}
		renewed := attempt.currentLease()
		renewed.ExpiresAt = renewed.ExpiresAt.Add(time.Minute)
		if err := attempt.RenewLease(renewed); err != nil {
			t.Fatalf("renew callback authority: %v", err)
		}
		close(lifecycle.releaseFirst)
		if err := <-done; err != nil {
			t.Fatalf("run stopped retry: %v", err)
		}

		events := lifecycle.events()
		if len(events) != 2 {
			t.Fatalf("stopped callback count = %d, want 2", len(events))
		}
		if events[0].At != events[1].At || events[0].IdempotencyKey != events[1].IdempotencyKey {
			t.Fatalf("retry changed idempotency facts: first=%+v retry=%+v", events[0], events[1])
		}
		if events[0].LeaseExpiresAt.Equal(events[1].LeaseExpiresAt) || !events[1].LeaseExpiresAt.Equal(renewed.ExpiresAt) {
			t.Fatalf("retry lease expiry = %s, want refreshed %s after %s", events[1].LeaseExpiresAt, renewed.ExpiresAt, events[0].LeaseExpiresAt)
		}
	})

	t.Run("returns fenced failure without retry", func(t *testing.T) {
		lifecycle := &captureStoppedSequenceLifecycle{failures: []error{HTTPError{Status: http.StatusConflict, Fenced: true}}}
		err := captureStoppedTestAttempt(t, time.UnixMilli(1000).UTC(), lifecycle, time.Second).Run(context.Background())
		if !errors.Is(err, ErrControlPlaneFenced) {
			t.Fatalf("stopped callback error = %v, want fenced", err)
		}
		if calls := len(lifecycle.events()); calls != 1 {
			t.Fatalf("fenced callback count = %d, want 1", calls)
		}
	})

	t.Run("bounds retry by close timeout", func(t *testing.T) {
		lifecycle := &captureStoppedSequenceLifecycle{repeat: HTTPError{Status: http.StatusServiceUnavailable, Retryable: true}}
		err := captureStoppedTestAttempt(t, time.UnixMilli(1000).UTC(), lifecycle, 150*time.Millisecond).Run(context.Background())
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("stopped callback error = %v, want deadline exceeded", err)
		}
		if calls := len(lifecycle.events()); calls < 1 || calls > 3 {
			t.Fatalf("bounded callback count = %d, want 1..3", calls)
		}
	})
}

func TestCaptureAttemptRenewsExactLeaseWithoutChangingEpoch(t *testing.T) {
	coordinator := &captureTestCoordinator{}
	attempt := &PionCaptureAttempt{coordinator: coordinator, lease: capturesignaling.WorkerLease{Owner: "worker", Token: "old", ExpiresAt: time.Now().Add(time.Minute)}, authority: recordercapture.AttemptAuthority{CaptureEpoch: 12}}
	renewed := capturesignaling.WorkerLease{Owner: "worker", Token: "new", ExpiresAt: time.Now().Add(2 * time.Minute)}
	if err := attempt.RenewLease(renewed); err != nil {
		t.Fatalf("renew lease: %v", err)
	}
	if got := attempt.currentLease(); got.Token != renewed.Token || got.ExpiresAt != renewed.ExpiresAt {
		t.Fatalf("lease = %#v, want %#v", got, renewed)
	}
	if attempt.authority.CaptureEpoch != 12 {
		t.Fatalf("lease renewal changed capture epoch to %d", attempt.authority.CaptureEpoch)
	}
}

func capturePlanWatchPulledTrack(t *testing.T, mid, suffix string) captureplane.PulledCaptureTrack {
	t.Helper()
	return captureplane.PulledCaptureTrack{
		CaptureTrack: captureplane.CaptureTrack{
			OwnerReference: "owner-" + captureplane.ProviderReference(suffix), TrackReference: "track-" + captureplane.ProviderReference(suffix),
			ParticipantID: captureTestID(t, "88888888-8888-4888-8888-888888888888"), ParticipantGeneration: 1,
			Source: captureplane.TrackSourceMicrophone, Kind: captureplane.TrackKindAudio, RequestedLayer: captureplane.TrackLayerAuto,
		},
		MID: captureplane.ProviderReference(mid),
	}
}

func capturePlanWatchPlan(t *testing.T, authority captureplan.PlanAuthority, revision captureplane.PlanRevision, at time.Time, stop captureplan.StopState, tracks ...captureplane.PulledCaptureTrack) captureplan.Plan {
	t.Helper()
	participants := make([]captureplan.ParticipantSnapshot, 0, len(tracks))
	participantIDs := make(map[utilities.ID]struct{}, len(tracks))
	planTracks := make([]captureplan.TrackSnapshot, 0, len(tracks))
	for _, track := range tracks {
		if _, exists := participantIDs[track.ParticipantID]; !exists {
			participants = append(participants, captureplan.ParticipantSnapshot{ID: track.ParticipantID, Generation: track.ParticipantGeneration, DisplayName: "Participant", JoinOrdinal: int64(len(participants) + 1), Lifecycle: captureplan.ParticipantActive})
			participantIDs[track.ParticipantID] = struct{}{}
		}
		planTracks = append(planTracks, captureplan.TrackSnapshot{
			ParticipantID: track.ParticipantID, ParticipantGeneration: track.ParticipantGeneration,
			Source: track.Source, Kind: track.Kind, OwnerReference: track.OwnerReference, TrackReference: track.TrackReference,
			OwnerMID: "owner-mid-" + track.MID, PublicationReference: captureplan.PublicationReference("publication-" + track.MID), RequestedLayer: track.RequestedLayer,
		})
	}
	stopRequestedAt := time.Time{}
	if stop != captureplan.StopStateRunning {
		stopRequestedAt = at
	}
	plan, err := captureplan.NewPlan(captureplan.PlanInput{
		Authority: authority, Revision: revision, LayoutProfile: captureplan.LayoutProfileComposite720PV1,
		ParticipantLimit: captureplan.MaximumParticipants, InputBitrateBPS: captureplan.MaximumInputBitrateBPS,
		EffectiveDeadline: at.Add(time.Hour), StopState: stop, StopRequestedAt: stopRequestedAt,
		Participants: participants, Tracks: planTracks,
	})
	if err != nil {
		t.Fatalf("create capture plan watch revision %d: %v", revision, err)
	}
	return plan
}

func capturePlanWatchAttempt(t *testing.T, planAuthority captureplan.PlanAuthority, readyAt *time.Time, peer CapturePeer, coordinator captureCoordinator, plans recordercapture.PlanSource, storage *captureTestStorage, lifecycle CaptureLifecyclePort, now func() time.Time, initialWait, closeTimeout time.Duration) *PionCaptureAttempt {
	t.Helper()
	var ready *time.Time
	if readyAt != nil {
		value := readyAt.UTC()
		ready = &value
	}
	authority := recordercapture.AttemptAuthority{
		Envelope: recordingpipeline.RecorderJobEnvelope{BundleSchemaVersion: recordingpipeline.RecordingBundleSchema, KeyHandle: "key-handle"}, EnvelopeDigest: append([]byte(nil), planAuthority.EnvelopeDigest...),
		TenantID: planAuthority.TenantID, SpaceID: planAuthority.SpaceID, EpisodeID: planAuthority.EpisodeID, RecordingID: planAuthority.RecordingID, JobID: planAuthority.JobID,
		PlanHandle: planAuthority.PlanHandle, AttemptCount: planAuthority.AttemptCount, FencingGeneration: planAuthority.FencingGeneration,
		CaptureEpoch: planAuthority.CaptureEpoch, HardDeadline: now().Add(time.Hour), CaptureReadyAt: ready,
	}
	return &PionCaptureAttempt{
		authority: authority, lease: capturesignaling.WorkerLease{Owner: "worker", Token: "lease", ExpiresAt: now().Add(time.Hour)},
		peer: peer, coordinator: coordinator, plans: plans, keys: storage, objects: storage, bundles: storage, lifecycle: lifecycle,
		config: CaptureAttemptConfig{InitialPlanWait: initialWait, CloseTimeout: closeTimeout, Now: now}.normalized(), ready: ready != nil,
	}
}

type captureTimeoutError struct{}

func (captureTimeoutError) Error() string   { return "timeout" }
func (captureTimeoutError) Timeout() bool   { return true }
func (captureTimeoutError) Temporary() bool { return true }

type captureTestTrack struct {
	capture  captureplane.PulledCaptureTrack
	codec    string
	packets  []*rtp.Packet
	readAt   int
	readErr  error
	deadline time.Time
}

type captureBlockingTestTrack struct {
	started chan struct{}
	release chan struct{}
}

func (*captureBlockingTestTrack) CaptureTrack() captureplane.PulledCaptureTrack {
	return captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{Kind: captureplane.TrackKindAudio}, MID: "0"}
}
func (*captureBlockingTestTrack) MID() captureplane.ProviderReference { return "0" }
func (*captureBlockingTestTrack) Codec() string                       { return "opus" }
func (*captureBlockingTestTrack) RID() string                         { return "" }
func (t *captureBlockingTestTrack) ReadRTP() (*rtp.Packet, interceptor.Attributes, error) {
	close(t.started)
	<-t.release
	return nil, nil, errors.New("reader released")
}
func (*captureBlockingTestTrack) SetReadDeadline(time.Time) error { return nil }

func (t *captureTestTrack) CaptureTrack() captureplane.PulledCaptureTrack { return t.capture }
func (t *captureTestTrack) MID() captureplane.ProviderReference           { return t.capture.MID }
func (t *captureTestTrack) Codec() string                                 { return t.codec }
func (t *captureTestTrack) RID() string                                   { return "" }
func (t *captureTestTrack) ReadRTP() (*rtp.Packet, interceptor.Attributes, error) {
	if t.readAt < len(t.packets) {
		packet := t.packets[t.readAt]
		t.readAt++
		return packet, nil, nil
	}
	return nil, nil, t.readErr
}
func (t *captureTestTrack) SetReadDeadline(deadline time.Time) error {
	t.deadline = deadline
	return nil
}

type captureTestPeer struct {
	err                error
	epoch              captureplane.CaptureEpoch
	order              *[]string
	keyFrameRequests   []captureplane.ProviderReference
	keyFrameRequestErr error
}

func (p *captureTestPeer) RegisterTracks([]captureplane.PulledCaptureTrack) error { return nil }
func (p *captureTestPeer) CreateLocalOffer(context.Context, ...captureplane.ProviderReference) (captureplane.Negotiation, error) {
	return captureplane.Negotiation{}, nil
}
func (p *captureTestPeer) AnswerRemoteOffer(context.Context, captureplane.Negotiation) (captureplane.Description, error) {
	return captureplane.Description{}, nil
}
func (p *captureTestPeer) ApplyRemoteAnswer(context.Context, captureplane.Negotiation) error {
	return nil
}
func (p *captureTestPeer) Epoch() captureplane.CaptureEpoch {
	if p.epoch == 0 {
		return 1
	}
	return p.epoch
}
func (p *captureTestPeer) WaitForTrack(context.Context, captureplane.ProviderReference) (CaptureMediaTrack, error) {
	return nil, errors.New("not implemented")
}
func (p *captureTestPeer) RequestKeyFrame(mid captureplane.ProviderReference) error {
	p.keyFrameRequests = append(p.keyFrameRequests, mid)
	return p.keyFrameRequestErr
}
func (p *captureTestPeer) Error() error { return p.err }
func (p *captureTestPeer) Close() error {
	if p.order != nil {
		*p.order = append(*p.order, "peer")
	}
	return nil
}

type captureTestSignaling struct{}

func (*captureTestSignaling) Execute(context.Context, capturesignaling.ExecuteRequest) (capturesignaling.Execution, error) {
	return capturesignaling.Execution{}, errors.New("capture test signaling is not called")
}

type captureTestPlans struct{}

func (*captureTestPlans) WaitForPlan(context.Context, captureplan.WaitInput) (captureplan.Plan, error) {
	return captureplan.Plan{}, errors.New("capture test plan source is not called")
}

type captureTestPlanSource struct{ plan captureplan.Plan }

func (p *captureTestPlanSource) WaitForPlan(context.Context, captureplan.WaitInput) (captureplan.Plan, error) {
	return p.plan, nil
}

type captureTestCoordinator struct {
	order  *[]string
	forces []bool
}

func (c *captureTestCoordinator) Bootstrap(context.Context, captureplan.Plan) (recordercapture.Snapshot, error) {
	return recordercapture.Snapshot{PlanRevision: 1}, nil
}
func (c *captureTestCoordinator) Reconcile(context.Context, captureplan.Plan) (recordercapture.Snapshot, error) {
	return recordercapture.Snapshot{PlanRevision: 1}, nil
}
func (c *captureTestCoordinator) Snapshot() (recordercapture.Snapshot, error) {
	return recordercapture.Snapshot{PlanRevision: 1}, nil
}
func (c *captureTestCoordinator) Close(_ context.Context, force bool) error {
	if c.order != nil {
		*c.order = append(*c.order, "provider")
	}
	c.forces = append(c.forces, force)
	return nil
}
func (c *captureTestCoordinator) RenewLease(capturesignaling.WorkerLease) error { return nil }

type captureTestLifecycle struct {
	ready   []CaptureReadyEvent
	stopped []CaptureStoppedEvent
	order   *[]string
}

type captureStoppedSequenceLifecycle struct {
	mu           sync.Mutex
	failures     []error
	repeat       error
	stopped      []CaptureStoppedEvent
	firstCall    chan struct{}
	releaseFirst chan struct{}
}

func (*captureStoppedSequenceLifecycle) Ready(context.Context, CaptureReadyEvent) error {
	return nil
}

func (l *captureStoppedSequenceLifecycle) Stopped(ctx context.Context, event CaptureStoppedEvent) error {
	l.mu.Lock()
	l.stopped = append(l.stopped, event)
	call := len(l.stopped)
	var err error
	if call <= len(l.failures) {
		err = l.failures[call-1]
	} else {
		err = l.repeat
	}
	firstCall := l.firstCall
	releaseFirst := l.releaseFirst
	l.mu.Unlock()
	if call == 1 && firstCall != nil {
		close(firstCall)
		select {
		case <-releaseFirst:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return err
}

func (l *captureStoppedSequenceLifecycle) events() []CaptureStoppedEvent {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]CaptureStoppedEvent(nil), l.stopped...)
}

func (l *captureTestLifecycle) Ready(_ context.Context, event CaptureReadyEvent) error {
	l.ready = append(l.ready, event)
	return nil
}
func (l *captureTestLifecycle) Stopped(_ context.Context, event CaptureStoppedEvent) error {
	l.stopped = append(l.stopped, event)
	if l.order != nil {
		*l.order = append(*l.order, "stopped")
	}
	return nil
}

type captureTestStorage struct {
	mu            sync.Mutex
	key           []byte
	accessed      chan struct{}
	accessOnce    sync.Once
	accesses      int
	reserves      uint64
	uploads       int
	finalizes     int
	commits       int
	manifests     []recordingbundle.Manifest
	bundles       []recordingbundle.Bundle
	upload        CaptureObjectUpload
	uploadHistory []CaptureObjectUpload
	finalize      func(context.Context, CaptureBundleFinalize) (CaptureBundleUpload, error)
}

type captureFinalizeReplayStorage struct {
	service            recordingobjects.Service
	repository         *captureFinalizeReplayRepository
	firstUploadStarted chan struct{}
	firstCommitStarted chan struct{}
	uploadBodies       [][]byte
	uploadCalls        int
	commitCalls        int
	objectPresent      bool
	objectCommitted    bool
	blockFirstUpload   bool
	acceptFirstUpload  bool
	cancelFirstCommit  bool
	// answerMissingObject answers a commit without a stored object the way the API does, instead of a retryable error.
	answerMissingObject bool
	commitLeaseTokens   []string
}

func newCaptureFinalizeReplayStorage(t *testing.T, now time.Time) *captureFinalizeReplayStorage {
	t.Helper()
	repository := new(captureFinalizeReplayRepository)
	store := &captureFinalizeReplayStore{now: now}
	service, err := recordingobjects.NewService(objectstorage.NewService(store), repository, recordingobjects.Config{Now: func() time.Time { return now }})
	if err != nil {
		t.Fatalf("new recording object service: %v", err)
	}
	return &captureFinalizeReplayStorage{
		service: service, repository: repository,
		firstUploadStarted: make(chan struct{}), firstCommitStarted: make(chan struct{}), blockFirstUpload: true,
	}
}

func (s *captureFinalizeReplayStorage) AccessKey(context.Context, CaptureKeyRequest) (CaptureDataKey, error) {
	return CaptureDataKey{Plaintext: bytesOf(0x41), EncryptionContextDigest: bytesOf(0xcd)}, nil
}

func (s *captureFinalizeReplayStorage) Reserve(_ context.Context, input BundleReserveRequest) (BundleReservation, error) {
	const allocationID = "88888888-8888-4888-8888-888888888888"
	authority := captureFinalizeReplayAuthority(input)
	s.repository.allocation = recordingobjects.Allocation{
		ID: allocationID, ReservationRequestID: input.ReservationRequestID, AllocationVersion: 1,
		Authority: authority, SequenceNumber: 0, State: "reserved",
		ObjectKey:               fmt.Sprintf("temporary/recordings/%s/capture/%d/bundles/0/%s.bundle", input.RecordingID, input.CaptureEpoch, allocationID),
		EncryptionContextDigest: append([]byte(nil), input.EncryptionContextDigest...),
	}
	return BundleReservation{ReservationID: allocationID, Sequence: 0, AllocationVersion: 1, ObjectKey: s.repository.allocation.ObjectKey}, nil
}

func (s *captureFinalizeReplayStorage) Finalize(ctx context.Context, input CaptureBundleFinalize) (CaptureBundleUpload, error) {
	checksum, err := hex.DecodeString(input.ObjectSHA256)
	if err != nil {
		return CaptureBundleUpload{}, err
	}
	manifest := input.Bundle.Manifest
	result, err := s.service.Finalize(ctx, recordingobjects.FinalizeInput{
		Authority: captureFinalizeReplayAuthority(input.Authority), AllocationID: input.Reservation.ReservationID,
		ExpectedByteSize: input.ObjectSize, ExpectedChecksumSHA256: checksum, ContentType: input.ContentType,
		Codec: input.Codec, Layer: input.Layer,
		MonotonicStartMillis: manifest.MonotonicRange.StartMilliseconds, MonotonicEndMillis: manifest.MonotonicRange.EndMilliseconds,
		MediaStartMillis: manifest.MediaRange.StartMilliseconds, MediaEndMillis: manifest.MediaRange.EndMilliseconds,
	})
	if err != nil {
		return CaptureBundleUpload{}, err
	}
	return CaptureBundleUpload{Reservation: input.Reservation, UploadToken: result.UploadToken, SignedURL: result.UploadURL}, nil
}

func (s *captureFinalizeReplayStorage) Upload(ctx context.Context, input CaptureObjectUpload) error {
	s.uploadCalls++
	s.uploadBodies = append(s.uploadBodies, append([]byte(nil), input.Body...))
	if s.uploadCalls == 1 && s.blockFirstUpload {
		if s.acceptFirstUpload {
			s.objectPresent = true
		}
		close(s.firstUploadStarted)
		<-ctx.Done()
		return ctx.Err()
	}
	s.objectPresent = true
	return nil
}

func (s *captureFinalizeReplayStorage) Commit(ctx context.Context, input CaptureBundleCommit) error {
	s.commitCalls++
	s.commitLeaseTokens = append(s.commitLeaseTokens, input.Authority.LeaseToken)
	if s.objectCommitted {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if !s.objectPresent && s.answerMissingObject {
		return HTTPError{Status: http.StatusNotFound, Code: "bundle.object_missing", Terminal: true}
	}
	if !s.objectPresent {
		return ErrControlPlaneRetryable
	}
	s.objectCommitted = true
	if s.cancelFirstCommit {
		s.cancelFirstCommit = false
		close(s.firstCommitStarted)
		<-ctx.Done()
		return ctx.Err()
	}
	return nil
}

func captureFinalizeReplayAuthority(input BundleReserveRequest) recordingobjects.Authority {
	return recordingobjects.Authority{
		TenantID: input.TenantID, EpisodeID: input.EpisodeID, RecordingID: input.RecordingID, JobID: input.JobID, ObjectHandle: input.ObjectHandle,
		AttemptCount: input.Attempt, FencingGeneration: input.FencingGeneration, CaptureEpoch: int64(input.CaptureEpoch), EnvelopeDigest: mustDecodeCaptureDigest(input.EnvelopeDigest),
		LeaseToken: input.LeaseToken, LeaseOwner: input.LeaseOwner, LeaseExpiresAt: input.LeaseExpiresAt,
	}
}

func mustDecodeCaptureDigest(value string) []byte {
	digest, _ := hex.DecodeString(value)
	return digest
}

type captureFinalizeReplayRepository struct {
	allocation    recordingobjects.Allocation
	finalizeCalls int
}

func (*captureFinalizeReplayRepository) Authorize(context.Context, recordingobjects.Authority) error {
	return nil
}

func (*captureFinalizeReplayRepository) BundleSchema(context.Context, recordingobjects.Authority) (string, error) {
	return recordingbundle.Version, nil
}

func (*captureFinalizeReplayRepository) ReserveAllocation(context.Context, recordingobjects.ReserveInput) (recordingobjects.Allocation, error) {
	return recordingobjects.Allocation{}, recordingobjects.ErrRepositoryUnavailable
}

func (*captureFinalizeReplayRepository) GetAllocationByReservationRequest(context.Context, string) (recordingobjects.Allocation, error) {
	return recordingobjects.Allocation{}, recordingobjects.ErrAllocationNotFound
}

func (r *captureFinalizeReplayRepository) FinalizeAllocation(_ context.Context, allocation recordingobjects.Allocation) error {
	r.finalizeCalls++
	r.allocation = allocation
	return nil
}

func (r *captureFinalizeReplayRepository) GetAllocation(context.Context, string) (recordingobjects.Allocation, error) {
	return r.allocation, nil
}

func (*captureFinalizeReplayRepository) GetAllocationByTokenHash(context.Context, []byte) (recordingobjects.Allocation, error) {
	return recordingobjects.Allocation{}, recordingobjects.ErrAllocationNotFound
}

func (*captureFinalizeReplayRepository) CreateAllocation(context.Context, recordingobjects.Allocation) error {
	return recordingobjects.ErrRepositoryUnavailable
}

func (*captureFinalizeReplayRepository) CommitAllocation(context.Context, recordingobjects.Allocation, objectstorage.ObjectFacts, []byte, time.Time) (recordingobjects.Bundle, error) {
	return recordingobjects.Bundle{}, recordingobjects.ErrRepositoryUnavailable
}

type captureFinalizeReplayStore struct {
	now time.Time
}

func (*captureFinalizeReplayStore) PutObject(context.Context, objectstorage.PutObjectInput) (objectstorage.Object, error) {
	return objectstorage.Object{}, nil
}

func (*captureFinalizeReplayStore) GetObject(context.Context, string) (objectstorage.ObjectReader, error) {
	return objectstorage.ObjectReader{}, nil
}

func (*captureFinalizeReplayStore) InspectObject(context.Context, string) (objectstorage.ObjectFacts, error) {
	return objectstorage.ObjectFacts{}, nil
}

func (*captureFinalizeReplayStore) DeleteObject(context.Context, string) error {
	return nil
}

func (s *captureFinalizeReplayStore) CreateUploadURL(context.Context, objectstorage.CreateUploadURLInput) (objectstorage.SignedURL, error) {
	return objectstorage.SignedURL{Method: "PUT", URL: "https://storage.test/upload", ExpiresAt: s.now.Add(time.Minute)}, nil
}

func (*captureFinalizeReplayStore) CreateDownloadURL(context.Context, objectstorage.CreateDownloadURLInput) (objectstorage.SignedURL, error) {
	return objectstorage.SignedURL{}, nil
}

func (*captureFinalizeReplayStore) CreateDeleteURL(context.Context, objectstorage.CreateDeleteURLInput) (objectstorage.SignedURL, error) {
	return objectstorage.SignedURL{}, nil
}

func (s *captureTestStorage) AccessKey(context.Context, CaptureKeyRequest) (CaptureDataKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.accesses++
	if s.accessed != nil {
		s.accessOnce.Do(func() { close(s.accessed) })
	}
	return CaptureDataKey{Plaintext: append([]byte(nil), s.key...), EncryptionContextDigest: bytesOf(0xcd)}, nil
}
func (s *captureTestStorage) Reserve(context.Context, BundleReserveRequest) (BundleReservation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sequence := s.reserves
	s.reserves++
	return BundleReservation{ReservationID: "allocation-id", Sequence: sequence, AllocationVersion: 1, ObjectKey: "recording/bundle/1"}, nil
}
func (s *captureTestStorage) Finalize(ctx context.Context, input CaptureBundleFinalize) (CaptureBundleUpload, error) {
	if s.finalize != nil {
		return s.finalize(ctx, input)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.finalizes++
	return CaptureBundleUpload{Reservation: input.Reservation, UploadToken: "upload-token"}, nil
}
func (s *captureTestStorage) Upload(_ context.Context, input CaptureObjectUpload) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.uploads++
	s.upload = CaptureObjectUpload{Upload: input.Upload, Body: append([]byte(nil), input.Body...), ContentType: input.ContentType, Checksum: input.Checksum}
	s.uploadHistory = append(s.uploadHistory, s.upload)
	return nil
}
func (s *captureTestStorage) Commit(_ context.Context, input CaptureBundleCommit) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.commits++
	s.manifests = append(s.manifests, input.Bundle.Manifest)
	bundle := input.Bundle
	bundle.Fragments = nil
	bundle.TrackTimeline = append([]recordingbundle.TrackTimelineEvent(nil), bundle.TrackTimeline...)
	bundle.LayoutTimeline = append([]recordingbundle.LayoutTimelineEvent(nil), bundle.LayoutTimeline...)
	bundle.Gaps = append([]recordingbundle.Gap(nil), bundle.Gaps...)
	s.bundles = append(s.bundles, bundle)
	return nil
}

func captureTestID(t testing.TB, value string) utilities.ID {
	t.Helper()
	id, err := utilities.ParseID(value)
	if err != nil {
		t.Fatalf("parse test ID: %v", err)
	}
	return id
}

func captureStoppedTestAttempt(t *testing.T, now time.Time, lifecycle CaptureLifecyclePort, closeTimeout time.Duration) *PionCaptureAttempt {
	t.Helper()
	authority := captureTestPlanAtEpoch(t, 2, 1, now).Authority()
	plan, err := captureplan.NewPlan(captureplan.PlanInput{
		Authority: authority, Revision: 1, LayoutProfile: captureplan.LayoutProfileComposite720PV1,
		ParticipantLimit: captureplan.MaximumParticipants, InputBitrateBPS: captureplan.MaximumInputBitrateBPS,
		EffectiveDeadline: now.Add(time.Hour), StopState: captureplan.StopStateRequested, StopRequestedAt: now,
	})
	if err != nil {
		t.Fatalf("create stopped callback plan: %v", err)
	}
	return capturePlanWatchAttempt(t, authority, nil, &captureTestPeer{epoch: 2}, &captureTestCoordinator{}, &captureTestPlanSource{plan: plan}, &captureTestStorage{key: bytesOf(0x42)}, lifecycle, func() time.Time { return now }, 0, closeTimeout)
}

func captureTestPlan(t *testing.T, revision captureplane.PlanRevision, now time.Time) captureplan.Plan {
	return captureTestPlanAtEpoch(t, 2, revision, now)
}

func captureTestPlanAtEpoch(t *testing.T, epoch captureplane.CaptureEpoch, revision captureplane.PlanRevision, now time.Time) captureplan.Plan {
	t.Helper()
	plan, err := captureplan.NewPlan(captureplan.PlanInput{
		Authority: captureplan.PlanAuthority{
			PlanHandle: "11111111-1111-4111-8111-111111111111", TenantID: captureTestID(t, "22222222-2222-4222-8222-222222222222"), SpaceID: captureTestID(t, "33333333-3333-4333-8333-333333333333"),
			EpisodeID: captureTestID(t, "44444444-4444-4444-8444-444444444444"), RecordingID: captureTestID(t, "55555555-5555-4555-8555-555555555555"), JobID: captureTestID(t, "66666666-6666-4666-8666-666666666666"),
			AttemptCount: 1, FencingGeneration: 1, CaptureEpoch: epoch, EnvelopeDigest: bytesOf(0x42),
		},
		Revision: revision, LayoutProfile: captureplan.LayoutProfileComposite720PV1, ParticipantLimit: captureplan.MaximumParticipants,
		InputBitrateBPS: captureplan.MaximumInputBitrateBPS, EffectiveDeadline: now.Add(time.Hour), StopState: captureplan.StopStateRunning,
	})
	if err != nil {
		t.Fatalf("new capture test plan: %v", err)
	}
	return plan
}

func newCaptureTestWriter(t *testing.T, origin time.Time) (*captureBundleWriter, *captureTestStorage) {
	t.Helper()
	storage := &captureTestStorage{key: bytesOf(0x41)}
	attempt := &PionCaptureAttempt{
		authority: recordercapture.AttemptAuthority{
			TenantID: captureTestID(t, "22222222-2222-4222-8222-222222222222"), SpaceID: captureTestID(t, "33333333-3333-4333-8333-333333333333"),
			EpisodeID: captureTestID(t, "44444444-4444-4444-8444-444444444444"), RecordingID: captureTestID(t, "55555555-5555-4555-8555-555555555555"), JobID: captureTestID(t, "66666666-6666-4666-8666-666666666666"),
			CaptureEpoch: 2, AttemptCount: 2, FencingGeneration: 2, Envelope: recordingpipeline.RecorderJobEnvelope{BundleSchemaVersion: recordingpipeline.RecordingBundleSchema, KeyHandle: "key-handle"}, EnvelopeDigest: bytesOf(0x42), CaptureReadyAt: &origin,
		},
		lease: capturesignaling.WorkerLease{Owner: "worker", Token: "lease", ExpiresAt: time.Now().Add(time.Minute)},
		keys:  storage, objects: storage, bundles: storage,
		config: CaptureAttemptConfig{Now: func() time.Time {
			return origin
		}}.normalized(),
	}
	return newCaptureBundleWriter(attempt), storage
}

func activateCaptureTestTrack(writer *captureBundleWriter, track *captureTestTrack, origin time.Time, epoch uint64) {
	writer.setOrigin(origin)
	mid := track.MID().String()
	identity := track.CaptureTrack()
	writer.bindings[mid] = identity
	writer.active[mid] = recordingbundle.TrackIdentity{TrackID: identity.TrackReference.String(), Epoch: epoch, MID: mid, Codec: track.Codec(), Layer: identity.RequestedLayer.String()}
}

var _ CapturePeer = (*captureTestPeer)(nil)
var _ CaptureMediaTrack = (*captureTestTrack)(nil)
var _ CaptureKeyPort = (*captureTestStorage)(nil)
var _ CaptureObjectPort = (*captureTestStorage)(nil)
var _ CaptureBundleSink = (*captureTestStorage)(nil)

func TestCaptureBundleWriterPersistsTracksWithPersistentClockSkew(t *testing.T) {
	origin := time.UnixMilli(1000).UTC()
	writer, storage := newCaptureTestWriter(t, origin)
	key := append([]byte(nil), storage.key...)
	audio := &captureTestTrack{capture: captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{TrackReference: "audio", OwnerReference: "owner", Kind: captureplane.TrackKindAudio, RequestedLayer: captureplane.TrackLayerAuto}, MID: "0"}, codec: "opus"}
	video := &captureTestTrack{capture: captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{TrackReference: "video", OwnerReference: "owner", Kind: captureplane.TrackKindVideo, RequestedLayer: captureplane.TrackLayerAuto}, MID: "1"}, codec: "vp8"}
	activateCaptureTestTrack(writer, audio, origin, 2)
	activateCaptureTestTrack(writer, video, origin, 2)
	const (
		finalSecond             = 600
		slowAudioTicksPerSecond = 46_400
	)
	for second := range finalSecond + 1 {
		at := origin.Add(time.Duration(second) * time.Second)
		videoPacket := &rtp.Packet{Header: rtp.Header{SequenceNumber: uint16(second), Timestamp: uint32(second * 90_000)}, Payload: []byte{1}}
		if err := writer.addPacket(context.Background(), video, videoPacket, at); err != nil {
			t.Fatalf("add video packet at second %d: %v", second, err)
		}
		audioSequence := second
		if second == 1 {
			audioSequence = 2
		} else if second == 2 {
			audioSequence = 1
		}
		audioPacket := &rtp.Packet{Header: rtp.Header{SequenceNumber: uint16(audioSequence), Timestamp: uint32(audioSequence * slowAudioTicksPerSecond)}, Payload: []byte{2}}
		if err := writer.addPacket(context.Background(), audio, audioPacket, at); err != nil {
			t.Fatalf("add audio packet at second %d: %v", second, err)
		}
	}
	if err := writer.close(recordingbundle.CloseReasonFinalStop, origin.Add((finalSecond+1)*time.Second)); err != nil {
		t.Fatalf("close skewed capture: %v", err)
	}
	if storage.commits > finalSecond/10+5 {
		t.Fatalf("clock skew caused %d bundles for %d seconds of capture", storage.commits, finalSecond+1)
	}
	packetCounts := map[string]int{}
	timestamps := map[string]map[uint16]uint32{"audio": {}, "video": {}}
	for index, upload := range storage.uploadHistory {
		bundle, err := recordingbundle.Decrypt(key, upload.Body)
		if err != nil {
			t.Fatalf("decrypt bundle %d: %v", index, err)
		}
		if duration := bundle.Manifest.MonotonicRange.EndMilliseconds - bundle.Manifest.MonotonicRange.StartMilliseconds; duration > recordingbundle.MaxBundleDurationMilliseconds {
			t.Fatalf("bundle %d monotonic duration = %d", index, duration)
		}
		if duration := bundle.Manifest.MediaRange.EndMilliseconds - bundle.Manifest.MediaRange.StartMilliseconds; duration > recordingbundle.MaxBundleDurationMilliseconds {
			t.Fatalf("bundle %d media duration = %d", index, duration)
		}
		if index > 0 {
			previous, err := recordingbundle.Decrypt(key, storage.uploadHistory[index-1].Body)
			if err != nil {
				t.Fatalf("decrypt previous bundle %d: %v", index-1, err)
			}
			if err := recordingbundle.ValidateSequence(previous, bundle); err != nil {
				t.Fatalf("bundle %d sequence: %v", index, err)
			}
		}
		for _, fragment := range bundle.Fragments {
			packetCounts[fragment.Track.TrackID] += len(fragment.Packets)
			for _, packet := range fragment.Packets {
				timestamps[fragment.Track.TrackID][packet.SequenceNumber] = packet.Timestamp
			}
		}
	}
	for _, trackID := range []string{"audio", "video"} {
		if packetCounts[trackID] != finalSecond+1 {
			t.Fatalf("%s packets = %d, want %d", trackID, packetCounts[trackID], finalSecond+1)
		}
	}
	if got := timestamps["audio"][finalSecond]; got != finalSecond*slowAudioTicksPerSecond {
		t.Fatalf("final audio timestamp = %d, want sender clock %d", got, finalSecond*slowAudioTicksPerSecond)
	}
	if got := timestamps["video"][finalSecond]; got != finalSecond*90_000 {
		t.Fatalf("final video timestamp = %d, want sender clock %d", got, finalSecond*90_000)
	}
	if got := timestamps["audio"][1]; got != slowAudioTicksPerSecond {
		t.Fatalf("reordered audio timestamp = %d, want %d", got, slowAudioTicksPerSecond)
	}
}

func TestCaptureBundleWriterRebasesSnapshotsAfterDelayedStartAndRotation(t *testing.T) {
	origin := time.UnixMilli(1000).UTC()
	writer, storage := newCaptureTestWriter(t, origin)
	track := &captureTestTrack{capture: captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{TrackReference: "track", OwnerReference: "owner", Kind: captureplane.TrackKindAudio, RequestedLayer: captureplane.TrackLayerAuto}, MID: "0"}, codec: "opus"}
	activateCaptureTestTrack(writer, track, origin, 2)
	writer.hasLayout = true
	writer.layout = recordingbundle.LayoutTimelineEvent{Kind: recordingbundle.LayoutEventSnapshot, Revision: 1, Layout: "grid"}
	for i := range 6 {
		at := origin.Add(time.Duration(20+i*5) * time.Second)
		packet := &rtp.Packet{Header: rtp.Header{SequenceNumber: uint16(i + 1), Timestamp: uint32(100 + i*240000)}, Payload: []byte{1}}
		if err := writer.addPacket(context.Background(), track, packet, at); err != nil {
			t.Fatalf("packet %d after delayed start: %v", i, err)
		}
		if writer.assembler != nil && writer.assembler.Closed() {
			t.Fatal("cadence-closed bundle must be committed before a stop or track-change event")
		}
	}
	if err := writer.close(recordingbundle.CloseReasonFinalStop, origin.Add(46*time.Second)); err != nil {
		t.Fatalf("close rotated capture: %v", err)
	}
	if storage.commits < 2 {
		t.Fatalf("committed %d bundles, want multiple rotations", storage.commits)
	}
}

func TestCaptureBundleWriterAdvancesBoundaryAfterAcceptedControlEvent(t *testing.T) {
	origin := time.UnixMilli(1000).UTC()
	writer, storage := newCaptureTestWriter(t, origin)
	track := &captureTestTrack{capture: captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{TrackReference: "track", OwnerReference: "owner", Kind: captureplane.TrackKindAudio, RequestedLayer: captureplane.TrackLayerAuto}, MID: "0"}, codec: "opus"}
	activateCaptureTestTrack(writer, track, origin, 2)
	writer.hasLayout = true
	writer.layout = recordingbundle.LayoutTimelineEvent{Kind: recordingbundle.LayoutEventSnapshot, Revision: 1, Layout: string(captureplan.LayoutProfileComposite720PV1)}
	packetAt := origin.Add(70 * time.Second)
	packet := &rtp.Packet{Header: rtp.Header{SequenceNumber: 1, Timestamp: 100}, Payload: []byte{1}}
	if err := writer.addPacket(context.Background(), track, packet, packetAt); err != nil {
		t.Fatalf("add packet: %v", err)
	}
	controlAt := origin.Add(73 * time.Second)
	if err := writer.reconcileTracks(context.Background(), captureTestPlan(t, 2, controlAt), nil, controlAt); err != nil {
		t.Fatalf("accept control event: %v", err)
	}
	if writer.lastMono != 73_000 || writer.lastMedia != 73_000 {
		t.Fatalf("writer clocks = %d/%d, want accepted control boundary 73000/73000", writer.lastMono, writer.lastMedia)
	}
	if err := writer.close(recordingbundle.CloseReasonFinalStop, origin.Add(74*time.Second)); err != nil {
		t.Fatalf("close after control event: %v", err)
	}
	if len(storage.manifests) < 2 {
		t.Fatalf("committed %d bundles, want control and final bundles", len(storage.manifests))
	}
	for index := 1; index < len(storage.manifests); index++ {
		previous := storage.manifests[index-1]
		current := storage.manifests[index]
		if current.MonotonicRange.StartMilliseconds < previous.MonotonicRange.EndMilliseconds {
			t.Fatalf("bundle %d starts at %d before previous end %d: manifests=%+v", index, current.MonotonicRange.StartMilliseconds, previous.MonotonicRange.EndMilliseconds, storage.manifests)
		}
	}
}

func TestCaptureBundleWriterClampsQueuedPacketToAcceptedControlBoundary(t *testing.T) {
	origin := time.UnixMilli(1000).UTC()
	writer, storage := newCaptureTestWriter(t, origin)
	track := &captureTestTrack{capture: captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{TrackReference: "track", OwnerReference: "owner", Kind: captureplane.TrackKindAudio, RequestedLayer: captureplane.TrackLayerAuto}, MID: "0"}, codec: "opus"}
	activateCaptureTestTrack(writer, track, origin, 2)
	writer.hasLayout = true
	writer.layout = recordingbundle.LayoutTimelineEvent{Kind: recordingbundle.LayoutEventSnapshot, Revision: 1, Layout: string(captureplan.LayoutProfileComposite720PV1)}
	first := &rtp.Packet{Header: rtp.Header{SequenceNumber: 1, Timestamp: 100}, Payload: []byte{1}}
	if err := writer.addPacket(context.Background(), track, first, origin); err != nil {
		t.Fatalf("add first packet: %v", err)
	}
	controlAt := origin.Add(10 * time.Second)
	if err := writer.setLayout(context.Background(), captureTestPlan(t, 2, controlAt), controlAt); err != nil {
		t.Fatalf("accept control event: %v", err)
	}
	queued := &rtp.Packet{Header: rtp.Header{SequenceNumber: 2, Timestamp: 100 + 9*48_000}, Payload: []byte{2}}
	if err := writer.addPacket(context.Background(), track, queued, origin.Add(9*time.Second)); err != nil {
		t.Fatalf("add queued packet: %v", err)
	}
	if err := writer.close(recordingbundle.CloseReasonFinalStop, origin.Add(11*time.Second)); err != nil {
		t.Fatalf("close after queued packet: %v", err)
	}
	for index := 1; index < len(storage.bundles); index++ {
		if err := recordingbundle.ValidateSequence(storage.bundles[index-1], storage.bundles[index]); err != nil {
			t.Fatalf("bundle %d follows accepted control boundary: %v; manifests=%+v", index, err, storage.manifests)
		}
	}
}

func TestCaptureBundleWriterDropsQueuedPacketAfterPlanRebind(t *testing.T) {
	origin := time.UnixMilli(1000).UTC()
	writer, storage := newCaptureTestWriter(t, origin)
	key := append([]byte(nil), storage.key...)
	firstBinding := capturePlanWatchPulledTrack(t, "0", "first-binding")
	latestBinding := capturePlanWatchPulledTrack(t, "0", "latest-binding")
	firstTrack := &captureTestTrack{capture: firstBinding, codec: "opus"}
	latestTrack := &captureTestTrack{capture: latestBinding, codec: "opus"}
	authority := captureTestPlanAtEpoch(t, 2, 1, origin).Authority()
	if err := writer.reconcileTracks(context.Background(), capturePlanWatchPlan(t, authority, 1, origin, captureplan.StopStateRunning, firstBinding), map[string]CaptureMediaTrack{"0": firstTrack}, origin); err != nil {
		t.Fatalf("apply first binding: %v", err)
	}
	if err := writer.reconcileTracks(context.Background(), capturePlanWatchPlan(t, authority, 2, origin.Add(time.Second), captureplan.StopStateRunning, latestBinding), map[string]CaptureMediaTrack{"0": latestTrack}, origin.Add(time.Second)); err != nil {
		t.Fatalf("apply latest binding: %v", err)
	}
	queued := &rtp.Packet{Header: rtp.Header{SequenceNumber: 1, Timestamp: 100}, Payload: []byte{1}}
	if err := writer.addPacket(context.Background(), firstTrack, queued, origin.Add(2*time.Second)); err != nil {
		t.Fatalf("drop queued prior-binding packet: %v", err)
	}
	if writer.assembler != nil {
		t.Fatal("queued prior-binding packet created media state after rebind")
	}
	accepted := &rtp.Packet{Header: rtp.Header{SequenceNumber: 2, Timestamp: 200}, Payload: []byte{2}}
	if err := writer.addPacket(context.Background(), latestTrack, accepted, origin.Add(2*time.Second)); err != nil {
		t.Fatalf("add latest-binding packet: %v", err)
	}
	if err := writer.close(recordingbundle.CloseReasonFinalStop, origin.Add(3*time.Second)); err != nil {
		t.Fatalf("close rebound writer: %v", err)
	}
	storage.mu.Lock()
	uploads := append([]CaptureObjectUpload(nil), storage.uploadHistory...)
	storage.mu.Unlock()
	packets := 0
	for uploadIndex, upload := range uploads {
		bundle, err := recordingbundle.Decrypt(key, upload.Body)
		if err != nil {
			t.Fatalf("decrypt rebound writer bundle %d: %v", uploadIndex, err)
		}
		for _, fragment := range bundle.Fragments {
			if fragment.Track.TrackID != latestBinding.TrackReference.String() {
				t.Fatalf("queued prior binding reached bundle: %+v", fragment)
			}
			for _, packet := range fragment.Packets {
				packets++
				if packet.SequenceNumber != accepted.SequenceNumber {
					t.Fatalf("persisted packet sequence = %d, want %d", packet.SequenceNumber, accepted.SequenceNumber)
				}
			}
		}
	}
	if packets != 1 {
		t.Fatalf("persisted packet count = %d, want 1", packets)
	}
}

func TestCaptureBundleWriterRotatesForDelayedLayoutEvent(t *testing.T) {
	origin := time.UnixMilli(1000).UTC()
	writer, storage := newCaptureTestWriter(t, origin)
	track := &captureTestTrack{capture: captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{TrackReference: "track", OwnerReference: "owner", Kind: captureplane.TrackKindAudio, RequestedLayer: captureplane.TrackLayerAuto}, MID: "0"}, codec: "opus"}
	activateCaptureTestTrack(writer, track, origin, 2)
	writer.hasLayout = true
	writer.layout = recordingbundle.LayoutTimelineEvent{Kind: recordingbundle.LayoutEventSnapshot, Revision: 1, Layout: string(captureplan.LayoutProfileComposite720PV1)}
	packet := &rtp.Packet{Header: rtp.Header{SequenceNumber: 1, Timestamp: 100}, Payload: []byte{1}}
	if err := writer.addPacket(context.Background(), track, packet, origin); err != nil {
		t.Fatalf("add packet: %v", err)
	}
	controlAt := origin.Add(20 * time.Second)
	if err := writer.setLayout(context.Background(), captureTestPlan(t, 2, controlAt), controlAt); err != nil {
		t.Fatalf("accept delayed layout: %v", err)
	}
	if writer.layout.Revision != 2 || writer.lastMono != 20_000 || writer.lastMedia != 20_000 {
		t.Fatalf("layout state = revision %d clocks %d/%d", writer.layout.Revision, writer.lastMono, writer.lastMedia)
	}
	if err := writer.close(recordingbundle.CloseReasonFinalStop, origin.Add(21*time.Second)); err != nil {
		t.Fatalf("close delayed layout capture: %v", err)
	}
	gapStart := int64(0)
	foundRevision := false
	for index, bundle := range storage.bundles {
		if index > 0 {
			if err := recordingbundle.ValidateSequence(storage.bundles[index-1], bundle); err != nil {
				t.Fatalf("bundle %d sequence: %v; manifests=%+v", index, err, storage.manifests)
			}
		}
		for _, gap := range bundle.Gaps {
			if gap.Reason != "no_rtp" {
				continue
			}
			if gap.StartMonotonicMilliseconds != gapStart || gap.StartMediaMilliseconds != gapStart {
				t.Fatalf("bundle %d no-RTP gap starts at %d/%d, want %d", index, gap.StartMonotonicMilliseconds, gap.StartMediaMilliseconds, gapStart)
			}
			gapStart = gap.EndMonotonicMilliseconds
			if gap.EndMediaMilliseconds != gapStart || gap.Terminal {
				t.Fatalf("bundle %d no-RTP gap = %+v", index, gap)
			}
		}
		for _, layout := range bundle.LayoutTimeline {
			if layout.Revision == 2 && layout.MonotonicMilliseconds == 20_000 && layout.MediaMilliseconds == 20_000 {
				foundRevision = true
			}
		}
	}
	if gapStart != 20_000 {
		t.Fatalf("no-RTP gap coverage ends at %d, want 20000", gapStart)
	}
	if !foundRevision {
		t.Fatal("revision 2 layout event was not committed at the delayed control boundary")
	}
}
