package httpapi

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/q9labs/chalk/apps/api/internal/accessgrants"
	"github.com/q9labs/chalk/apps/api/internal/authentication"
	"github.com/q9labs/chalk/apps/api/internal/authorization"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/synctokens"
)

type seatSubjects struct{ subject synctokens.Input }

func (s seatSubjects) GetSyncTokenSubject(context.Context, synctokens.SubjectKey) (synctokens.Input, error) {
	return s.subject, nil
}

// A person with Episode write access must not be able to take an Agent's seat and post cards as it; the backend
// credential that admitted the Agent still refreshes its token, and people's seats are unchanged.
func TestIssueSyncTokenRefusesAgentSeatToSessions(t *testing.T) {
	tenantID := mustID(t, "11111111-1111-4111-8111-111111111111")
	spaceID := mustID(t, "22222222-2222-4222-8222-222222222222")
	episodeID := mustID(t, "33333333-3333-4333-8333-333333333333")
	participantID := mustID(t, "44444444-4444-4444-8444-444444444444")
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := synctokens.NewService(synctokens.Config{Issuer: "chalk", Audience: "sync", KeyID: "k1", PrivateKey: key})
	if err != nil {
		t.Fatal(err)
	}
	path := "/tenants/" + tenantID.String() + "/spaces/" + spaceID.String() + "/episodes/" + episodeID.String() + "/participants/" + participantID.String() + "/sync-token"
	session := authentication.Principal{Kind: authentication.PrincipalUser, UserID: mustID(t, "77777777-7777-4777-8777-777777777777")}
	apiKey := authentication.Principal{Kind: authentication.PrincipalAPIKey, TenantID: tenantID, APIKeyID: mustID(t, "66666666-6666-4666-8666-666666666666"), Scopes: []authentication.Scope{authentication.ScopeEpisodesWrite}}

	for _, tc := range []struct {
		name      string
		agent     bool
		principal authentication.Principal
		status    int
	}{
		{"session collaborator cannot take an agent's seat", true, session, http.StatusForbidden},
		{"tenant API key refreshes an agent's seat", true, apiKey, http.StatusCreated},
		{"session collaborator still issues a person's seat", false, session, http.StatusCreated},
	} {
		t.Run(tc.name, func(t *testing.T) {
			subject := synctokens.Input{
				TenantID: tenantID, SpaceID: spaceID, EpisodeID: episodeID, ParticipantID: participantID, ParticipantGeneration: 1,
				AdmissionLifecycleIntentID: mustID(t, "55555555-5555-4555-8555-555555555555"), DisplayName: "Notes agent", Role: "collaborator",
				Capabilities: []string{"sendChat"}, Agent: tc.agent,
			}
			router := chi.NewRouter()
			router.Use(func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					next.ServeHTTP(w, r.WithContext(authentication.ContextWithPrincipal(r.Context(), tc.principal)))
				})
			})
			policy := authorization.NewTenantPolicy(admissionMemberships{}, admissionTenants{serviceID: "backend"})
			issueSyncTokenEndpoint(synctokens.NewBroker(seatSubjects{subject}, signer), policy).Mount(router, RateLimitOptions{})

			response := httptest.NewRecorder()
			router.ServeHTTP(response, httptest.NewRequest(http.MethodPost, path, nil))
			if response.Code != tc.status {
				t.Fatalf("status = %d, want %d: %s", response.Code, tc.status, response.Body.String())
			}
			if tc.status == http.StatusForbidden && !strings.Contains(response.Body.String(), `"identity.kind_forbidden"`) {
				t.Fatalf("body = %s, want identity.kind_forbidden", response.Body.String())
			}
		})
	}
}

// Media replacement without an expected connection checks only the generation, so the Agent policy must hold on the
// access-grant path too: a collaborator's session cannot mint the Agent's Sync token there, a Tenant API key can.
func TestAccessGrantRefusesAgentSeatToSessions(t *testing.T) {
	tenantID := mustID(t, "11111111-1111-4111-8111-111111111111")
	spaceID := mustID(t, "22222222-2222-4222-8222-222222222222")
	episodeID := mustID(t, "33333333-3333-4333-8333-333333333333")
	participantID := mustID(t, "44444444-4444-4444-8444-444444444444")
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	issuer, err := accessgrants.NewIssuer(accessgrants.IssuerConfig{Issuer: "chalk", KeyID: "key", PrivateKey: private})
	if err != nil {
		t.Fatal(err)
	}
	verifier, err := accessgrants.NewVerifier(accessgrants.VerifierConfig{Issuer: "chalk", VerificationKeys: map[string]ed25519.PublicKey{"key": public}})
	if err != nil {
		t.Fatal(err)
	}
	signer, err := synctokens.NewService(synctokens.Config{Issuer: "chalk", Audience: "sync", KeyID: "k1", PrivateKey: private})
	if err != nil {
		t.Fatal(err)
	}
	session := authentication.Principal{Kind: authentication.PrincipalUser, UserID: mustID(t, "77777777-7777-4777-8777-777777777777")}
	apiKey := authentication.Principal{Kind: authentication.PrincipalAPIKey, TenantID: tenantID, APIKeyID: mustID(t, "66666666-6666-4666-8666-666666666666"), Scopes: []authentication.Scope{authentication.ScopeEpisodesWrite}}

	for _, tc := range []struct {
		name      string
		principal authentication.Principal
		forbidden bool
	}{
		{"session collaborator cannot take an agent's seat by replacing its media", session, true},
		{"tenant API key replaces an agent's media", apiKey, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			plane := &goneSessionPlane{Issuer: issuer}
			repo := &goneSessionRepository{current: synctokens.Input{
				TenantID: tenantID, SpaceID: spaceID, EpisodeID: episodeID, ParticipantID: participantID, ParticipantGeneration: 1,
				AdmissionLifecycleIntentID: mustID(t, "55555555-5555-4555-8555-555555555555"), DisplayName: "Notes agent", Role: "collaborator",
				Capabilities: []string{"sendChat"}, Agent: true,
			}}
			active := accessgrants.NewActiveAuthorizer(repo)
			endpoint := issueAccessGrantEndpoint(synctokens.NewBroker(repo, signer), plane, verifier, active, active, plane, plane, plane, plane)
			_, err := endpoint.handle(authentication.ContextWithPrincipal(context.Background(), tc.principal), issueAccessGrantRequest{
				TenantID: tenantID, SpaceID: spaceID, EpisodeID: episodeID, ParticipantID: participantID,
				MediaClients: mediaplane.AllClientProviders(),
				Body:         issueAccessGrantBody{ParticipantGeneration: 1, ReplaceMediaConnection: true},
			})
			if !tc.forbidden {
				if err != nil {
					t.Fatalf("API key replacement: %v", err)
				}
				return
			}
			if apiErr := episodeLifecycleRules.apiError(err); apiErr.Status != http.StatusForbidden || apiErr.Code != "identity.kind_forbidden" {
				t.Fatalf("session replacement = %v (%d %s), want identity.kind_forbidden 403", err, apiErr.Status, apiErr.Code)
			}
			if plane.created != 0 {
				t.Fatal("a refused Agent seat still created a media connection")
			}
		})
	}
}
