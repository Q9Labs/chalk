package httpapi

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/authentication"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/synctokens"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// An idempotent replay returns the admission the first request committed, so the Agent policy must hold when the
// credentials are signed: a person replaying a backend's admission of an Agent gets no seat.
func TestAdmissionReplayKeepsTheAgentSeatPolicy(t *testing.T) {
	if testing.Short() {
		t.Skip("postgres integration")
	}
	databaseURL := os.Getenv(config.DatabaseURL)
	if databaseURL == "" {
		databaseURL = config.DefaultDatabaseURL
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := pool.Ping(ctx); err != nil {
		t.Skipf("postgres unavailable: %v", err)
	}
	newID := func() utilities.ID {
		id, err := utilities.NewID()
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	tenantID, spaceID, episodeID := newID(), newID(), newID()
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 30*time.Second)
		defer stop()
		for _, table := range []string{"sync_lifecycle_intents", "participant_join_seats", "participants", "identities", "sync_episode_control", "episodes", "spaces"} {
			if _, err := pool.Exec(cleanup, "delete from "+table+" where tenant_id = $1", tenantID.Bytes()); err != nil {
				t.Errorf("clean up %s: %v", table, err)
			}
		}
		if _, err := pool.Exec(cleanup, "delete from tenants where id = $1", tenantID.Bytes()); err != nil {
			t.Errorf("clean up tenant: %v", err)
		}
	})
	for _, seed := range []struct {
		query string
		args  []any
	}{
		{`insert into tenants(id, name) values($1, 'Agent replay')`, []any{tenantID.Bytes()}},
		{`insert into spaces(id, name, tenant_id, slug, media_plane) values($1, 'Agent replay', $2, $3, $4)`, []any{spaceID.Bytes(), tenantID.Bytes(), "agent-replay-" + spaceID.String(), string(mediaplane.ProviderChalkSFU)}},
		{`insert into episodes(id, status, space_id, tenant_id, config_snapshot) values($1, 'active', $2, $3, '{"roles":{"collaborator":["publishAudio"]},"admission_policy":{"mode":"open"}}'::jsonb || jsonb_build_object('media_plane_binding', jsonb_build_object('provider', $4::text)))`, []any{episodeID.Bytes(), spaceID.Bytes(), tenantID.Bytes(), mediaplane.ProviderChalkSFU.SettingName()}},
		{`insert into sync_episode_control(tenant_id, space_id, episode_id, folded_state, state_schema_version, state_digest, snapshot_bytes) values($1, $2, $3, '{}'::jsonb, 1, $4, 2)`, []any{tenantID.Bytes(), spaceID.Bytes(), episodeID.Bytes(), make([]byte, 32)}},
	} {
		if _, err := pool.Exec(ctx, seed.query, seed.args...); err != nil {
			t.Fatalf("seed Episode: %v", err)
		}
	}

	repository := postgres.NewEpisodeLifecycleRepository(pool)
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := synctokens.NewService(synctokens.Config{Issuer: "chalk", Audience: "sync", KeyID: "k1", PrivateKey: key})
	if err != nil {
		t.Fatal(err)
	}
	broker := synctokens.NewBroker(repository, signer)
	service := episodes.NewService(repository)
	backend := authentication.Principal{Kind: authentication.PrincipalAPIKey, TenantID: tenantID, APIKeyID: newID(), Scopes: []authentication.Scope{authentication.ScopeEpisodesWrite}}
	session := authentication.Principal{Kind: authentication.PrincipalUser, UserID: newID()}
	path := "/tenants/" + tenantID.String() + "/spaces/" + spaceID.String() + "/episodes/" + episodeID.String() + "/participants"
	admit := func(principal authentication.Principal, idempotencyKey, body string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		request.Header.Set(idempotencyKeyHeader, idempotencyKey)
		response := httptest.NewRecorder()
		admissionRouter(service, principal, broker).ServeHTTP(response, request)
		return response
	}

	if response := admit(backend, newID().String(), `{"name":"Notes agent","role":"collaborator","identity_external_id":"notes-agent","identity_kind":"agent"}`); response.Code != http.StatusCreated {
		t.Fatalf("backend admission of a new Agent = %d %s", response.Code, response.Body.String())
	}
	var identityID []byte
	if err := pool.QueryRow(ctx, `select id from identities where tenant_id = $1 and external_id = 'notes-agent'`, tenantID.Bytes()).Scan(&identityID); err != nil {
		t.Fatal(err)
	}
	replayed := `{"participant_id":"` + newID().String() + `","name":"Notes agent","role":"collaborator","identity_id":"` + utilities.IDFromBytes([16]byte(identityID)).String() + `"}`
	replayKey := newID().String()
	first := admit(backend, replayKey, replayed)
	if first.Code != http.StatusCreated || !strings.Contains(first.Body.String(), `"sync_token":"`) {
		t.Fatalf("backend admission by identity_id = %d %s, want 201 with a Sync token", first.Code, first.Body.String())
	}

	replay := admit(session, replayKey, replayed)
	if replay.Code != http.StatusForbidden || !strings.Contains(replay.Body.String(), `"identity.kind_forbidden"`) {
		t.Fatalf("session replay = %d %s, want identity.kind_forbidden 403", replay.Code, replay.Body.String())
	}
	for _, credential := range []string{`"sync_token"`, `"access"`, `"media"`} {
		if strings.Contains(replay.Body.String(), credential) {
			t.Fatalf("session replay returned %s: %s", credential, replay.Body.String())
		}
	}
}
