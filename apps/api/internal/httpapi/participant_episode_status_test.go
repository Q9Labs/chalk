package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/q9labs/chalk/apps/api/internal/accessgrants"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/synctokens"
)

type participantSeatProbe struct {
	lapsed      bool
	generations []int64
}

func (p *participantSeatProbe) ParticipantSeatLapsed(_ context.Context, _ synctokens.SubjectKey, generation int64) (bool, error) {
	p.generations = append(p.generations, generation)
	return p.lapsed, nil
}

type telemetryOnlyVerifier struct{ subject accessgrants.Subject }

func (v telemetryOnlyVerifier) VerifyTelemetry(_ context.Context, credential string) (accessgrants.Subject, error) {
	if credential != "telemetry" {
		return accessgrants.Subject{}, accessgrants.ErrInvalidAudience
	}
	return v.subject, nil
}

// The media credential has often expired when a frozen page returns, so the telemetry token must answer too.
func TestParticipantEpisodeStatusSaysWhetherTheOwnSeatLapsed(t *testing.T) {
	tenantID := mustID(t, "11111111-1111-4111-8111-111111111111")
	spaceID := mustID(t, "22222222-2222-4222-8222-222222222222")
	episodeID := mustID(t, "33333333-3333-4333-8333-333333333333")
	participantID := mustID(t, "44444444-4444-4444-8444-444444444444")
	otherID := mustID(t, "55555555-5555-4555-8555-555555555555")
	path := "/tenants/" + tenantID.String() + "/spaces/" + spaceID.String() + "/episodes/" + episodeID.String() + "/participants/"
	subject := accessgrants.Subject{TenantID: tenantID, SpaceID: spaceID, EpisodeID: episodeID, ParticipantID: participantID, ParticipantGeneration: 3}

	for _, test := range []struct {
		name, credential, participant, status string
		lapsed                                bool
		code                                  int
		body                                  string
		reads                                 int
	}{
		{"lapsed seat, telemetry token", "telemetry", participantID.String(), episodes.EpisodeStatusActive, true, http.StatusOK, `"seat_lapsed":true`, 1},
		{"seat left or removed, media credential", "media", participantID.String(), episodes.EpisodeStatusActive, false, http.StatusOK, `"seat_lapsed":false`, 1},
		{"ended Episode never reports a lapse", "telemetry", participantID.String(), episodes.EpisodeStatusEnded, true, http.StatusOK, `"seat_lapsed":false`, 0},
		{"another participant's seat", "telemetry", otherID.String(), episodes.EpisodeStatusActive, true, http.StatusForbidden, "", 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			seats := &participantSeatProbe{lapsed: test.lapsed}
			router := chi.NewRouter()
			participantEpisodeStatusEndpoint(&participantLobbyProbe{episode: episodes.Episode{Status: test.status}}, seats, telemetryOnlyVerifier{subject}, participantLobbyVerifier{subject: subject}).Mount(router, RateLimitOptions{})
			request := httptest.NewRequest(http.MethodGet, path+test.participant+"/episode-status", nil)
			request.Header.Set("Authorization", "Bearer "+test.credential)
			response := httptest.NewRecorder()
			router.ServeHTTP(response, request)
			if response.Code != test.code || !strings.Contains(response.Body.String(), test.body) {
				t.Fatalf("status/body = %d %s, want %d with %s", response.Code, response.Body.String(), test.code, test.body)
			}
			if len(seats.generations) != test.reads || (test.reads == 1 && seats.generations[0] != 3) {
				t.Fatalf("seat reads = %v, want %d of generation 3", seats.generations, test.reads)
			}
		})
	}
}
