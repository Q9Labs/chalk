package recordingpresentation

import (
	"bytes"
	"encoding/json"
	"slices"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// Sync deletes who came and went seven days after a class. The capture plans still know, so a Recording finished after
// that shows everyone under their name. A full plan leaves people out who are still there, so nobody leaves by it.
func TestAttendanceComesBackFromTheCapturePlans(t *testing.T) {
	origin := time.Date(2026, 12, 14, 9, 0, 0, 0, time.UTC)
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
	for index, name := range []string{"Teacher", "Pupil", "Late"} {
		people = append(people, captureplan.ParticipantSnapshot{ID: id(), Generation: 1, DisplayName: name, JoinOrdinal: int64(index + 1), Lifecycle: captureplan.ParticipantActive})
	}
	teacher, pupil, late := people[0], people[1], people[2]
	baseline, err := json.Marshal(controlSnapshotWire{ControlRevision: 1, Participants: []controlParticipantWire{{ID: teacher.ID.String(), DisplayName: teacher.DisplayName, AdmissionRevision: 1}}})
	if err != nil {
		t.Fatal(err)
	}
	authority := captureplan.PlanAuthority{
		PlanHandle: captureplan.PlanHandle(id().String()), TenantID: id(), SpaceID: id(), EpisodeID: id(), RecordingID: id(), JobID: id(),
		AttemptCount: 1, FencingGeneration: 1, CaptureEpoch: 1, EnvelopeDigest: bytes.Repeat([]byte{1}, 32),
	}
	var plans []CapturePlanFact
	for index, step := range []struct {
		at    time.Duration
		limit int
		who   []captureplan.ParticipantSnapshot
	}{
		{who: []captureplan.ParticipantSnapshot{teacher}, limit: 10},
		{at: -100 * time.Millisecond, who: []captureplan.ParticipantSnapshot{teacher, pupil}, limit: 10},
		{at: time.Second, who: []captureplan.ParticipantSnapshot{teacher, late}, limit: 2},
		{at: 2 * time.Second, who: []captureplan.ParticipantSnapshot{teacher, late}, limit: 10},
		{at: 3 * time.Second, who: []captureplan.ParticipantSnapshot{teacher}, limit: 10},
	} {
		plan, err := captureplan.NewPlan(captureplan.PlanInput{
			Authority: authority, Revision: captureplane.PlanRevision(index + 1), Cursors: captureplan.PlanCursors{EpisodeControlRevision: 1},
			LayoutProfile: captureplan.LayoutProfileComposite720PV1, ParticipantLimit: step.limit, InputBitrateBPS: 4_000_000,
			EffectiveDeadline: origin.Add(time.Hour), StopState: captureplan.StopStateRunning, Participants: step.who,
		})
		if err != nil {
			t.Fatal(err)
		}
		plans = append(plans, CapturePlanFact{Revision: int64(index + 1), Plan: plan, CreatedAt: origin.Add(step.at)})
	}
	source, err := RestoreAttendance(CompletionSource{
		PresentationHandle: id(), TenantID: id(), SpaceID: id(), EpisodeID: id(), RecordingID: id(),
		CaptureEpoch: 1, CaptureReadyAt: origin, DurationMillis: 4000, Profile: profile, SpaceName: "Class",
		EpisodeControlStartRevision: 1, EpisodeControlOriginRevision: 1, BaselineControlState: baseline,
		CapturePlanStartRevision: 1, CapturePlans: plans,
	})
	if err != nil {
		t.Fatal(err)
	}
	built, err := buildPresentation(source)
	if err != nil {
		t.Fatal(err)
	}
	type step struct {
		at   int64
		what string
	}
	var got []step
	for _, event := range built.Timeline.Events {
		switch event := event.(type) {
		case *ParticipantJoinedEvent:
			got = append(got, step{event.AtMillis, event.Participant.DisplayName + " joined"})
		case *ParticipantLeftEvent:
			got = append(got, step{event.AtMillis, map[string]string{pupil.ID.String(): "Pupil", late.ID.String(): "Late"}[event.ParticipantID] + " left"})
		}
	}
	want := []step{{0, "Pupil joined"}, {1000, "Late joined"}, {2000, "Pupil left"}, {3000, "Late left"}}
	if !slices.Equal(got, want) {
		t.Fatalf("attendance = %v, want %v", got, want)
	}
}
