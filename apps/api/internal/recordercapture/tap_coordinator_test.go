package recordercapture

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type tapTestPeer struct {
	selections [][]captureplane.PulledCaptureTrack
}

func (p *tapTestPeer) RegisterTracks(tracks []captureplane.PulledCaptureTrack) error {
	p.selections = append(p.selections, append([]captureplane.PulledCaptureTrack(nil), tracks...))
	return nil
}

func tapTestID(t *testing.T, value string) utilities.ID {
	t.Helper()
	id, err := utilities.ParseID(value)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func tapTestAuthority(t *testing.T, now time.Time) AttemptAuthority {
	t.Helper()
	job := recordingpipeline.Job{
		ID: tapTestID(t, "66666666-6666-4666-8666-666666666666"), TenantID: tapTestID(t, "22222222-2222-4222-8222-222222222222"),
		EpisodeID: tapTestID(t, "44444444-4444-4444-8444-444444444444"), RecordingID: tapTestID(t, "55555555-5555-4555-8555-555555555555"),
		Kind: recordingpipeline.JobKindCapture, AttemptCount: 1, AttemptLimit: 3, FencingGeneration: 1,
	}
	issued, err := recordingpipeline.NewRecorderJobAuthority(job, recordingpipeline.ClaimFacts{
		SpaceID: tapTestID(t, "33333333-3333-4333-8333-333333333333"), PolicySnapshotVersion: recordingpipeline.SupportedPolicySnapshotVersion,
		HardDeadline: now.Add(time.Hour), CaptureEpoch: 3,
	}, tapTestID(t, "77777777-7777-4777-8777-777777777777"), now)
	if err != nil {
		t.Fatal(err)
	}
	authority, err := NewAttemptAuthority(issued.Envelope, issued.EnvelopeDigest, capturesignaling.WorkerLease{Owner: "worker", Token: "lease", ExpiresAt: now.Add(time.Minute)})
	if err != nil {
		t.Fatal(err)
	}
	return authority
}

// tapTestPlan plans one microphone per named track; the first character of
// the name picks the Participant.
func tapTestPlan(t *testing.T, authority AttemptAuthority, revision captureplane.PlanRevision, now time.Time, tracks ...string) captureplan.Plan {
	t.Helper()
	input := captureplan.PlanInput{
		Authority: authority.planAuthority(), Revision: revision, LayoutProfile: captureplan.LayoutProfileComposite720PV1,
		ParticipantLimit: captureplan.MaximumParticipants, InputBitrateBPS: captureplan.MaximumInputBitrateBPS,
		EffectiveDeadline: now.Add(time.Hour), StopState: captureplan.StopStateRunning,
	}
	for index, track := range tracks {
		participant := tapTestID(t, strings.Repeat(track[:1], 8)+"-0000-4000-8000-000000000000")
		input.Participants = append(input.Participants, captureplan.ParticipantSnapshot{ID: participant, Generation: 1, DisplayName: track, JoinOrdinal: int64(index + 1), Lifecycle: captureplan.ParticipantActive})
		input.Tracks = append(input.Tracks, captureplan.TrackSnapshot{
			ParticipantID: participant, ParticipantGeneration: 1, Source: captureplane.TrackSourceMicrophone, Kind: captureplane.TrackKindAudio,
			OwnerReference: "session-" + captureplane.ProviderReference(track[:1]), TrackReference: captureplane.ProviderReference(track),
			OwnerMID: "0", PublicationReference: captureplan.PublicationReference("publication-" + track), RequestedLayer: captureplane.TrackLayerAuto,
		})
	}
	plan, err := captureplan.NewPlan(input)
	if err != nil {
		t.Fatal(err)
	}
	return plan
}

// TestTapCoordinatorSelectsPlannedTracksWithoutSignaling walks one attempt's
// plans through the tap coordinator: each new plan is one whole selection, a
// republished track gets a new MID so the attempt rebinds it, and stale,
// conflicting and closed calls fail as they do for the WebRTC coordinator.
func TestTapCoordinatorSelectsPlannedTracksWithoutSignaling(t *testing.T) {
	now := time.Now().UTC()
	authority := tapTestAuthority(t, now)
	peer := &tapTestPeer{}
	coordinator, err := NewTapCoordinator(authority, peer, Config{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := coordinator.Snapshot(); !errors.Is(err, ErrNotBootstrapped) {
		t.Fatalf("snapshot before bootstrap: %v", err)
	}
	initial := tapTestPlan(t, authority, 1, now, "alice-mic", "bob-mic")
	snapshot, err := coordinator.Bootstrap(t.Context(), initial)
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Tracks) != 2 || len(peer.selections) != 1 || !snapshot.Connection.ConnectionReference.IsZero() {
		t.Fatalf("bootstrap snapshot %+v selections %d", snapshot, len(peer.selections))
	}
	mids := map[string]captureplane.ProviderReference{}
	for _, track := range snapshot.Tracks {
		if !strings.HasPrefix(track.MID.String(), "tap-") {
			t.Fatalf("tap MID %q", track.MID)
		}
		mids[track.TrackReference.String()] = track.MID
	}
	if _, err := coordinator.Bootstrap(t.Context(), initial); err != nil || len(peer.selections) != 1 {
		t.Fatalf("repeated bootstrap err %v selections %d", err, len(peer.selections))
	}

	republished, err := coordinator.Reconcile(t.Context(), tapTestPlan(t, authority, 2, now, "alice-mic", "bob-mic-2"))
	if err != nil {
		t.Fatal(err)
	}
	if len(peer.selections) != 2 || len(peer.selections[1]) != 2 || republished.PlanRevision != 2 {
		t.Fatalf("reconcile selections %v", peer.selections)
	}
	for _, track := range republished.Tracks {
		if previous, ok := mids[track.TrackReference.String()]; ok != (track.MID == previous) {
			t.Fatalf("track %s MID %s, before %s", track.TrackReference, track.MID, previous)
		}
	}
	// A mute takes alice out of the plan and the unmute brings the same track back.
	if _, err := coordinator.Reconcile(t.Context(), tapTestPlan(t, authority, 3, now, "bob-mic-2")); err != nil {
		t.Fatal(err)
	}
	unmuted, err := coordinator.Reconcile(t.Context(), tapTestPlan(t, authority, 4, now, "alice-mic", "bob-mic-2"))
	if err != nil {
		t.Fatal(err)
	}
	for _, track := range unmuted.Tracks {
		if track.TrackReference == "alice-mic" && track.MID == mids["alice-mic"] {
			t.Fatal("the unmuted track kept its MID, so an attempt that missed the mute keeps reading the released one")
		}
	}
	if _, err := coordinator.Reconcile(t.Context(), initial); !errors.Is(err, ErrStalePlan) {
		t.Fatalf("stale reconcile: %v", err)
	}
	if _, err := coordinator.Reconcile(t.Context(), tapTestPlan(t, authority, 4, now, "alice-mic")); !errors.Is(err, ErrPlanConflict) {
		t.Fatalf("conflicting reconcile: %v", err)
	}

	renewed := authority.Lease
	renewed.ExpiresAt = renewed.ExpiresAt.Add(time.Minute)
	if err := coordinator.RenewLease(renewed); err != nil {
		t.Fatal(err)
	}
	renewed.Token = "other"
	if err := coordinator.RenewLease(renewed); !errors.Is(err, ErrLeaseRenewal) {
		t.Fatalf("foreign lease renewal: %v", err)
	}
	if err := coordinator.Close(t.Context(), true); err != nil {
		t.Fatal(err)
	}
	if _, err := coordinator.Reconcile(t.Context(), tapTestPlan(t, authority, 5, now)); !errors.Is(err, ErrCaptureClosed) {
		t.Fatalf("reconcile after close: %v", err)
	}
}
