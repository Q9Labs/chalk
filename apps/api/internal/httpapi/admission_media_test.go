package httpapi

import (
	"context"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// repeatedSeat is a seat an earlier request already got at generation 1.
type repeatedSeat struct {
	EpisodeLifecycleService
	earlier    episodes.EarlierAnswer
	generation int64
}

func (s *repeatedSeat) AdmitParticipant(_ context.Context, input episodes.AdmitParticipantInput) (episodes.Admission, error) {
	if input.StartOver == s.generation {
		s.generation++
		return episodes.Admission{Participant: episodes.Participant{Generation: s.generation}}, nil
	}
	return episodes.Admission{Participant: episodes.Participant{Generation: s.generation}, Earlier: &s.earlier}, nil
}

// Two repeated requests find the first connection timed out. The slower one read the seat before the faster one started it over.
func TestASlowerRepeatKeepsTheSeatAFasterOneStartedOver(t *testing.T) {
	seat := &repeatedSeat{earlier: episodes.EarlierAnswer{ConnectionID: "sfu-1"}, generation: 1}
	admission, _, join, err := admitWithMedia(t.Context(), seat, nil, episodes.AdmitParticipantInput{}, func(participant episodes.Participant) (mediaplane.Join, error) {
		if participant.Generation == 1 {
			seat.generation, seat.earlier.ConnectionID = 2, "sfu-3"
			return mediaplane.Join{ClientPayload: map[string]any{"connectionId": "sfu-2"}, HandsOutUnused: true}, nil
		}
		return mediaplane.Join{ClientPayload: map[string]any{"connectionId": "sfu-3"}, HandsOutUnused: true}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if admission.Participant.Generation != 2 || join.ClientPayload["connectionId"] != "sfu-3" {
		t.Fatalf("answered generation %d with %v, want the faster answer's generation 2 and sfu-3", admission.Participant.Generation, join.ClientPayload)
	}
}

func TestARepeatedAdmissionKeepsTheSeatOnlyWithItsConnection(t *testing.T) {
	for _, test := range []struct {
		name       string
		earlier    string
		handsOut   bool
		connection string
		generation int64
	}{
		{"the call server hands the connection out again", "sfu-1", true, "sfu-1", 1},
		{"the earlier request is still opening it", "", true, "sfu-1", 1},
		{"the connection was used or timed out", "sfu-1", true, "sfu-2", 2},
		{"an older call server closed it", "sfu-1", false, "sfu-2", 2},
		{"an older call server closes whichever is opened first", "", false, "sfu-2", 2},
	} {
		t.Run(test.name, func(t *testing.T) {
			seat := &repeatedSeat{earlier: episodes.EarlierAnswer{ConnectionID: test.earlier}, generation: 1}
			var opened []int64
			admission, _, _, err := admitWithMedia(t.Context(), seat, nil, episodes.AdmitParticipantInput{}, func(participant episodes.Participant) (mediaplane.Join, error) {
				opened = append(opened, participant.Generation)
				return mediaplane.Join{Provider: mediaplane.ProviderChalkSFU, ClientPayload: map[string]any{"connectionId": test.connection}, HandsOutUnused: test.handsOut}, nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if admission.Participant.Generation != test.generation || int64(len(opened)) != test.generation || opened[len(opened)-1] != test.generation {
				t.Fatalf("answered generation %d after opening media for %v, want generation %d", admission.Participant.Generation, opened, test.generation)
			}
		})
	}
}
