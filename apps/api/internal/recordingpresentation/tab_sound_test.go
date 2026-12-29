package recordingpresentation

import (
	"bytes"
	"encoding/json"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// The sound of a shared tab is in the Recording beside the tab's picture. It is never shown, and its owner stays muted.
func TestTabSoundIsRecordedAndNeverShown(t *testing.T) {
	origin := time.Date(2026, 12, 28, 9, 0, 0, 0, time.UTC)
	id := func() utilities.ID {
		t.Helper()
		value, err := utilities.NewID()
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	profile, err := NewComposite720PProfile()
	if err != nil {
		t.Fatal(err)
	}
	teacher := id()
	track := func(source captureplane.TrackSource) captureplan.TrackSnapshot {
		kind, _ := source.Kind()
		return captureplan.TrackSnapshot{
			ParticipantID: teacher, ParticipantGeneration: 1, Source: source, Kind: kind, RequestedLayer: captureplane.TrackLayerAuto,
			OwnerReference: "teacher", TrackReference: captureplane.ProviderReference(source), OwnerMID: captureplane.ProviderReference(source),
			PublicationReference: captureplan.PublicationReference("publication-" + source),
		}
	}
	plan, err := captureplan.NewPlan(captureplan.PlanInput{
		Authority: captureplan.PlanAuthority{
			PlanHandle: captureplan.PlanHandle(id().String()), TenantID: id(), SpaceID: id(), EpisodeID: id(), RecordingID: id(), JobID: id(),
			AttemptCount: 1, FencingGeneration: 1, CaptureEpoch: 1, EnvelopeDigest: bytes.Repeat([]byte{1}, 32),
		},
		Revision: 1, Cursors: captureplan.PlanCursors{EpisodeControlRevision: 1}, LayoutProfile: captureplan.LayoutProfileComposite720PV1,
		ParticipantLimit: 10, InputBitrateBPS: 4_000_000, EffectiveDeadline: origin.Add(time.Hour), StopState: captureplan.StopStateRunning,
		Participants: []captureplan.ParticipantSnapshot{{ID: teacher, Generation: 1, DisplayName: "Teacher", JoinOrdinal: 1, Lifecycle: captureplan.ParticipantActive}},
		Tracks:       []captureplan.TrackSnapshot{track(captureplane.TrackSourceScreen), track(captureplane.TrackSourceScreenAudio)},
	})
	if err != nil {
		t.Fatal(err)
	}
	baseline, err := json.Marshal(controlSnapshotWire{ControlRevision: 1, Participants: []controlParticipantWire{{ID: teacher.String(), DisplayName: "Teacher", AdmissionRevision: 1}}})
	if err != nil {
		t.Fatal(err)
	}
	built, err := buildPresentation(CompletionSource{
		PresentationHandle: id(), TenantID: id(), SpaceID: id(), EpisodeID: id(), RecordingID: id(),
		CaptureEpoch: 1, CaptureReadyAt: origin, DurationMillis: 4000, Profile: profile, SpaceName: "Class",
		EpisodeControlStartRevision: 1, EpisodeControlOriginRevision: 1, BaselineControlState: baseline,
		CapturePlanStartRevision: 1, CapturePlans: []CapturePlanFact{{Revision: 1, Plan: plan, CreatedAt: origin}},
	})
	if err != nil {
		t.Fatal(err)
	}
	shown := map[MediaKind]bool{}
	for _, media := range built.Timeline.Initial.Media {
		shown[media.Kind] = media.Visible
	}
	if visible, recorded := shown[MediaKindScreenAudio]; !recorded || visible || !shown[MediaKindScreenShare] {
		t.Fatalf("recorded media %v, want the screen shown and its sound recorded but never shown", shown)
	}
	if person := built.Timeline.Initial.Participants[0]; !person.MicrophoneMuted || !person.ScreenShareEnabled {
		t.Fatalf("tab sound changed the teacher to %+v", person)
	}
}
