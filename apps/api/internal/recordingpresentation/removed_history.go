package recordingpresentation

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
)

// RestoreAttendance reads from the capture plans who came and went after the Recording began. Sync deletes that history
// seven days after a class, and a Recording finished later still needs a name for everyone its media shows: without one
// the video cannot be made.
func RestoreAttendance(source CompletionSource) (CompletionSource, error) {
	people, err := controlParticipantsAtOrigin(source)
	if err != nil {
		return CompletionSource{}, err
	}
	lastPlan := make(map[string]int64)
	for _, fact := range source.CapturePlans {
		for _, person := range fact.Plan.Participants() {
			lastPlan[person.ID.String()] = fact.Revision
		}
	}
	source.EpisodeControlTailEvents = nil
	for _, fact := range source.CapturePlans {
		if fact.Revision <= source.CapturePlanStartRevision {
			continue
		}
		if err := source.restoreJoins(people, fact); err != nil {
			return CompletionSource{}, err
		}
		if err := source.restoreLeaves(people, fact, lastPlan); err != nil {
			return CompletionSource{}, err
		}
	}
	return source, nil
}

func (source *CompletionSource) restoreJoins(people map[string]Participant, fact CapturePlanFact) error {
	for _, person := range fact.Plan.Participants() {
		id := person.ID.String()
		if _, known := people[id]; known {
			continue
		}
		joined := joinedPayload{ID: id, DisplayName: person.DisplayName, AdmissionRevision: person.JoinOrdinal}
		if err := source.restoreEvent(people, fact, "participant_joined", joined); err != nil {
			return err
		}
	}
	return nil
}

func (source *CompletionSource) restoreLeaves(people map[string]Participant, fact CapturePlanFact, lastPlan map[string]int64) error {
	// A full plan leaves people out who are still in the class.
	if len(fact.Plan.Participants()) >= fact.Plan.ParticipantLimit() {
		return nil
	}
	for _, id := range slices.Sorted(maps.Keys(people)) {
		if !people[id].Joined || lastPlan[id] >= fact.Revision {
			continue
		}
		if err := source.restoreEvent(people, fact, "participant_left", participantPayload{ID: id}); err != nil {
			return err
		}
	}
	return nil
}

func (source *CompletionSource) restoreEvent(people map[string]Participant, fact CapturePlanFact, name string, payload any) error {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("%w: encode restored attendance", ErrInvalidCompletionSource)
	}
	// A plan can be older than the worker's capture-ready clock, as in schedulePlanTail.
	at := fact.CreatedAt
	if at.Before(source.CaptureReadyAt) {
		at = source.CaptureReadyAt
	}
	revision := source.EpisodeControlOriginRevision + int64(len(source.EpisodeControlTailEvents)) + 1
	event := ControlEventFact{Revision: revision, Name: name, Payload: encoded, CreatedAt: at}
	source.EpisodeControlTailEvents = append(source.EpisodeControlTailEvents, event)
	return applyControlFact(people, event, nil)
}
