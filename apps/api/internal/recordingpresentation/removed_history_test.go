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
	people := attendancePeople(t, "Teacher", "Pupil", "Late")
	teacher, pupil, late := people[0], people[1], people[2]
	got := restoredAttendance(t, []attendancePlan{
		{attempt: 1, who: []captureplan.ParticipantSnapshot{teacher}, limit: 10},
		{attempt: 1, at: -100 * time.Millisecond, who: []captureplan.ParticipantSnapshot{teacher, pupil}, limit: 10},
		{attempt: 1, at: time.Second, who: []captureplan.ParticipantSnapshot{teacher, late}, limit: 2},
		{attempt: 1, at: 2 * time.Second, who: []captureplan.ParticipantSnapshot{teacher, late}, limit: 10},
		{attempt: 1, at: 3 * time.Second, who: []captureplan.ParticipantSnapshot{teacher}, limit: 10},
	})
	want := []attendanceChange{{0, "Pupil joined"}, {1000, "Late joined"}, {2000, "Pupil left"}, {3000, "Late left"}}
	if !slices.Equal(got, want) {
		t.Fatalf("attendance = %v, want %v", got, want)
	}
}

// Every attempt numbers its own plans from 1. Someone who comes back is a new person to the Recording, and someone a new
// attempt does not see in its first plan has not left.
func TestAttendanceGoesOnThroughSeveralAttempts(t *testing.T) {
	people := attendancePeople(t, "Teacher", "Pupil", "Guest", "Guest again")
	teacher, pupil, guest, again := people[0], people[1], people[2], people[3]
	got := restoredAttendance(t, []attendancePlan{
		{attempt: 1, who: []captureplan.ParticipantSnapshot{teacher}, limit: 10},
		{attempt: 1, at: time.Second, who: []captureplan.ParticipantSnapshot{teacher, pupil}, limit: 10},
		{attempt: 1, at: 2 * time.Second, who: []captureplan.ParticipantSnapshot{teacher, pupil, guest}, limit: 10},
		{attempt: 2, at: 3 * time.Second, who: []captureplan.ParticipantSnapshot{teacher, guest}, limit: 10},
		{attempt: 2, at: 4 * time.Second, who: []captureplan.ParticipantSnapshot{teacher, pupil}, limit: 10},
		{attempt: 3, at: 5 * time.Second, who: []captureplan.ParticipantSnapshot{teacher, pupil}, limit: 10},
		{attempt: 3, at: 6 * time.Second, who: []captureplan.ParticipantSnapshot{teacher, pupil, again}, limit: 10},
		{attempt: 3, at: 7 * time.Second, who: []captureplan.ParticipantSnapshot{teacher, again}, limit: 10},
	})
	want := []attendanceChange{
		{1000, "Pupil joined"}, {2000, "Guest joined"}, {4000, "Guest left"}, {6000, "Guest again joined"}, {7000, "Pupil left"},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("attendance = %v, want %v", got, want)
	}
}

type attendancePlan struct {
	attempt int
	at      time.Duration
	limit   int
	who     []captureplan.ParticipantSnapshot
}

type attendanceChange struct {
	at   int64
	what string
}

func attendanceID(t *testing.T) utilities.ID {
	t.Helper()
	value, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	return value
}

func attendancePeople(t *testing.T, names ...string) []captureplan.ParticipantSnapshot {
	t.Helper()
	people := make([]captureplan.ParticipantSnapshot, 0, len(names))
	for index, name := range names {
		people = append(people, captureplan.ParticipantSnapshot{ID: attendanceID(t), Generation: 1, DisplayName: name, JoinOrdinal: int64(index + 1), Lifecycle: captureplan.ParticipantActive})
	}
	return people
}

// restoredAttendance is who comes and goes in the Recording these plans make. The first plan is what the Recording
// starts with.
func restoredAttendance(t *testing.T, steps []attendancePlan) []attendanceChange {
	t.Helper()
	origin := time.Date(2026, 12, 14, 9, 0, 0, 0, time.UTC)
	profile, err := NewComposite720PProfile()
	if err != nil {
		t.Fatal(err)
	}
	var baseline controlSnapshotWire
	baseline.ControlRevision = 1
	names := make(map[string]string)
	for _, person := range steps[0].who {
		baseline.Participants = append(baseline.Participants, controlParticipantWire{ID: person.ID.String(), DisplayName: person.DisplayName, AdmissionRevision: person.JoinOrdinal})
	}
	state, err := json.Marshal(baseline)
	if err != nil {
		t.Fatal(err)
	}
	authority := captureplan.PlanAuthority{
		TenantID: attendanceID(t), SpaceID: attendanceID(t), EpisodeID: attendanceID(t), RecordingID: attendanceID(t), JobID: attendanceID(t),
		EnvelopeDigest: bytes.Repeat([]byte{1}, 32),
	}
	var plans []CapturePlanFact
	revision := captureplane.PlanRevision(0)
	for index, step := range steps {
		revision++
		if authority.AttemptCount != step.attempt {
			revision = 1
			authority.PlanHandle = captureplan.PlanHandle(attendanceID(t).String())
			authority.AttemptCount, authority.FencingGeneration, authority.CaptureEpoch = step.attempt, int64(step.attempt), captureplane.CaptureEpoch(step.attempt)
		}
		plan, err := captureplan.NewPlan(captureplan.PlanInput{
			Authority: authority, Revision: revision, Cursors: captureplan.PlanCursors{EpisodeControlRevision: 1},
			LayoutProfile: captureplan.LayoutProfileComposite720PV1, ParticipantLimit: step.limit, InputBitrateBPS: 4_000_000,
			EffectiveDeadline: origin.Add(time.Hour), StopState: captureplan.StopStateRunning, Participants: step.who,
		})
		if err != nil {
			t.Fatal(err)
		}
		plans = append(plans, CapturePlanFact{Revision: int64(index + 1), Plan: plan, CreatedAt: origin.Add(step.at)})
		for _, person := range step.who {
			names[person.ID.String()] = person.DisplayName
		}
	}
	source, err := RestoreAttendance(CompletionSource{
		PresentationHandle: attendanceID(t), TenantID: attendanceID(t), SpaceID: attendanceID(t), EpisodeID: attendanceID(t), RecordingID: attendanceID(t),
		CaptureEpoch: int64(authority.CaptureEpoch), CaptureReadyAt: origin, DurationMillis: 10_000, Profile: profile, SpaceName: "Class",
		EpisodeControlStartRevision: 1, EpisodeControlOriginRevision: 1, BaselineControlState: state,
		CapturePlanStartRevision: 1, CapturePlans: plans,
	})
	if err != nil {
		t.Fatal(err)
	}
	built, err := buildPresentation(source)
	if err != nil {
		t.Fatal(err)
	}
	var got []attendanceChange
	for _, event := range built.Timeline.Events {
		switch event := event.(type) {
		case *ParticipantJoinedEvent:
			got = append(got, attendanceChange{event.AtMillis, event.Participant.DisplayName + " joined"})
		case *ParticipantLeftEvent:
			got = append(got, attendanceChange{event.AtMillis, names[event.ParticipantID] + " left"})
		}
	}
	return got
}
