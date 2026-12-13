package httpapi

import (
	"context"
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/accessgrants"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/synctokens"
)

type participantEpisodeStatusResponse struct {
	Status string `json:"status"`
	// SeatLapsed is true when the running Episode let this seat go because its presence lease ran out,
	// which is the one way of losing a seat that a client may answer by joining again on its own.
	SeatLapsed bool `json:"seat_lapsed"`
}

// ParticipantSeats says what became of a participant's own seat.
type ParticipantSeats interface {
	ParticipantSeatLapsed(context.Context, synctokens.SubjectKey, int64) (bool, error)
}

// A signed participant may read only its own Episode lifecycle and seat, including after
// active-participant authorization has stopped admitting media. The telemetry token is accepted
// because the media credential has often expired by the time a frozen page returns.
func participantEpisodeStatusEndpoint(service EpisodeLookup, seats ParticipantSeats, telemetry TelemetryVerifier, media ParticipantMediaVerifier) Endpoint[issueSyncTokenEndpointRequest, participantEpisodeStatusResponse] {
	return Get("/v1/tenants/{tenant_id}/spaces/{space_id}/episodes/{episode_id}/participants/{participant_id}/episode-status", "getParticipantEpisodeStatus",
		decodeIssueSyncTokenRequest,
		func(ctx context.Context, route issueSyncTokenEndpointRequest) (participantEpisodeStatusResponse, error) {
			subject, ok := accessgrants.SubjectFromContext(ctx)
			if !ok {
				return participantEpisodeStatusResponse{}, apiErrorUnauthenticated
			}
			if subject.TenantID != route.TenantID || subject.SpaceID != route.SpaceID || subject.EpisodeID != route.EpisodeID || subject.ParticipantID != route.ParticipantID {
				return participantEpisodeStatusResponse{}, forbidden(forbiddenRouteMismatch)
			}
			episode, err := service.GetEpisode(ctx, subject.TenantID, subject.SpaceID, subject.EpisodeID)
			if err != nil {
				return participantEpisodeStatusResponse{}, err
			}
			switch episode.Status {
			case episodes.EpisodeStatusActive, episodes.EpisodeStatusEnding, episodes.EpisodeStatusEnded:
				response := participantEpisodeStatusResponse{Status: episode.Status}
				if episode.Status == episodes.EpisodeStatusActive && !missingService(seats) {
					key := synctokens.SubjectKey{TenantID: subject.TenantID, SpaceID: subject.SpaceID, EpisodeID: subject.EpisodeID, ParticipantID: subject.ParticipantID}
					if response.SeatLapsed, err = seats.ParticipantSeatLapsed(ctx, key, subject.ParticipantGeneration); err != nil {
						return participantEpisodeStatusResponse{}, err
					}
				}
				return response, nil
			default:
				return participantEpisodeStatusResponse{}, apiErrorServiceUnavailable
			}
		}).Needs(service).Auth(APIAuthParticipantTelemetry).Middleware(requireTelemetryCredential(telemetry, media), noStoreParticipantEpisodeStatus).RateLimit(authenticatedReadRateLimit).
		Parameters(tenantIDParameter(), spaceIDParameter(), episodeIDParameter(), participantIDParameter()).
		Responds(http.StatusOK, "ParticipantEpisodeStatus", participantEpisodeStatusResponse{}).
		Errors(lifecycleReadErrors(apiErrorRateLimited, apiErrorInvalidSpaceID, apiErrorInvalidEpisodeID, apiErrorInvalidParticipantID, apiErrorEpisodeNotFound)...).
		ErrorRules(episodeLifecycleRules)
}

func noStoreParticipantEpisodeStatus(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}
