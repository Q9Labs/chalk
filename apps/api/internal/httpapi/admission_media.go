package httpapi

import (
	"context"

	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/synctokens"
)

// admitWithMedia admits a participant and opens the media connection their credentials name.
//
// A repeated request keeps a seat nobody has entered, so the earlier answer stays usable. That only holds while the call server
// hands out the connection that answer names. One that opened another connection has closed it, because it is an older version or
// because that connection was used or timed out. The seat then starts over: the earlier page is refused and asks for new access,
// instead of joining a call it cannot hear.
func admitWithMedia(ctx context.Context, service EpisodeLifecycleService, refresh SyncTokenRefreshIssuer, input episodes.AdmitParticipantInput, openMedia func(episodes.Participant) (mediaplane.Join, error)) (episodes.Admission, synctokens.Token, mediaplane.Join, error) {
	for {
		admission, err := service.AdmitParticipant(ctx, input)
		if err != nil || admission.AdmissionRequest != nil {
			return admission, synctokens.Token{}, mediaplane.Join{}, err
		}
		var credential synctokens.Token
		if !missingService(refresh) {
			participant := admission.Participant
			credential, err = refresh.IssueForParticipant(ctx, synctokens.SubjectKey{TenantID: participant.TenantID, SpaceID: participant.SpaceID, EpisodeID: participant.EpisodeID, ParticipantID: participant.ID}, backendCaller(ctx))
			if err != nil {
				return episodes.Admission{}, synctokens.Token{}, mediaplane.Join{}, err
			}
		}
		join, err := openMedia(admission.Participant)
		if err != nil {
			return episodes.Admission{}, synctokens.Token{}, mediaplane.Join{}, err
		}
		if generation := admission.Participant.Generation; admission.Earlier != nil && input.StartOver != generation && !keepsEarlierAnswer(*admission.Earlier, join) {
			input.StartOver = generation
			continue
		}
		return admission, credential, join, nil
	}
}

func keepsEarlierAnswer(earlier episodes.EarlierAnswer, join mediaplane.Join) bool {
	if !join.HandsOutUnused {
		return false
	}
	return earlier.ConnectionID == "" || join.ClientPayload["connectionId"] == earlier.ConnectionID
}
