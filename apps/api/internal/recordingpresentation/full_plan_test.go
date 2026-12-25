package recordingpresentation

import (
	"bytes"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// Eleven people are in the class and a plan holds ten, so the Recording has to finish without the eleventh. While the
// plan has a place left, a missing person still means the plan and the class disagree.
func TestARecordingFinishesWhenItsPlanWasFull(t *testing.T) {
	origin := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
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
	var people []captureplan.ParticipantSnapshot
	var state controlSnapshotWire
	for range 11 {
		person := captureplan.ParticipantSnapshot{
			ID: id(), Generation: 1, DisplayName: "Person", JoinOrdinal: int64(len(people) + 1), Lifecycle: captureplan.ParticipantActive,
		}
		people = append(people, person)
		state.Participants = append(state.Participants, controlParticipantWire{ID: person.ID.String(), DisplayName: "Person", AdmissionRevision: person.JoinOrdinal})
	}
	state.ControlRevision = 11
	baseline, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	finish := func(planned int) (builtPresentation, error) {
		t.Helper()
		plan, err := captureplan.NewPlan(captureplan.PlanInput{
			Authority: captureplan.PlanAuthority{
				PlanHandle: captureplan.PlanHandle(id().String()), TenantID: id(), SpaceID: id(), EpisodeID: id(), RecordingID: id(), JobID: id(),
				AttemptCount: 1, FencingGeneration: 1, CaptureEpoch: 1, EnvelopeDigest: bytes.Repeat([]byte{1}, 32),
			},
			Revision: 1, Cursors: captureplan.PlanCursors{EpisodeControlRevision: 11}, LayoutProfile: captureplan.LayoutProfileComposite720PV1,
			ParticipantLimit: 10, InputBitrateBPS: 4_000_000, EffectiveDeadline: origin.Add(time.Hour), StopState: captureplan.StopStateRunning,
			Participants: people[:planned],
		})
		if err != nil {
			t.Fatal(err)
		}
		return buildPresentation(CompletionSource{
			PresentationHandle: id(), TenantID: id(), SpaceID: id(), EpisodeID: id(), RecordingID: id(),
			CaptureEpoch: 1, CaptureReadyAt: origin, DurationMillis: 4000, Profile: profile, SpaceName: "Class",
			EpisodeControlStartRevision: 11, EpisodeControlOriginRevision: 11, BaselineControlState: baseline,
			CapturePlanStartRevision: 1, CapturePlans: []CapturePlanFact{{Revision: 1, Plan: plan, CreatedAt: origin}},
		})
	}

	if _, err := finish(10); err != nil {
		t.Fatalf("a Recording with a full plan did not finish: %v", err)
	}
	if _, err := finish(9); !errors.Is(err, ErrInvalidCompletionSource) {
		t.Fatalf("a plan with a free place left someone out and the Recording finished: %v", err)
	}
}
