package recordingpresentation

import "fmt"

// validateOmittedParticipants lets a full plan leave people out. With a place free, a missing person means the plan
// and the class disagree.
func validateOmittedParticipants(joined map[string]Participant, planned map[string]struct{}, places int) error {
	if len(planned) >= places {
		return nil
	}
	for id, participant := range joined {
		if _, exists := planned[id]; participant.Joined && !exists {
			return fmt.Errorf("%w: capture-ready plan omitted participant", ErrInvalidCompletionSource)
		}
	}
	return nil
}
