package recorderworker

import (
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
)

func participantDisplayNameAt(timeline recordingpresentation.Timeline, participantID string, atMillis int64) string {
	names := make(map[string]string, len(timeline.Initial.Participants))
	for _, participant := range timeline.Initial.Participants {
		names[participant.ID] = participant.DisplayName
	}
	for _, event := range timeline.Events {
		switch value := event.(type) {
		case recordingpresentation.ParticipantJoinedEvent:
			if value.AtMillis <= atMillis {
				names[value.Participant.ID] = value.Participant.DisplayName
			}
		case *recordingpresentation.ParticipantJoinedEvent:
			if value != nil && value.AtMillis <= atMillis {
				names[value.Participant.ID] = value.Participant.DisplayName
			}
		case recordingpresentation.ParticipantDisplayNameChangedEvent:
			if value.AtMillis <= atMillis {
				names[value.ParticipantID] = value.DisplayName
			}
		case *recordingpresentation.ParticipantDisplayNameChangedEvent:
			if value != nil && value.AtMillis <= atMillis {
				names[value.ParticipantID] = value.DisplayName
			}
		}
	}
	return names[participantID]
}

// microphoneInterval is the Recording-clock span a microphone carried media in.
type microphoneInterval struct {
	sourceID string
	startMS  int64
	endMS    int64
}

func microphoneOverlap(intervals []microphoneInterval, currentID string, start, end int64) bool {
	for _, interval := range intervals {
		if interval.sourceID != currentID && interval.startMS < end && interval.endMS > start {
			return true
		}
	}
	return false
}
