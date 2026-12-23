package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/authentication"
	"github.com/q9labs/chalk/apps/api/internal/authorization"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// Ending a call locks everybody in it. A person whose row something else holds for too long used to turn the end into
// a 500, which the server SDK reports as final.
func TestAnEndThatWaitsTooLongForALockCanBeSentAgain(t *testing.T) {
	if testing.Short() {
		t.Skip("postgres integration")
	}
	databaseURL := os.Getenv(config.DatabaseURL)
	if databaseURL == "" {
		databaseURL = config.DefaultDatabaseURL
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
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
	tenantID, spaceID, episodeID, participantID := newID(), newID(), newID(), newID()
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 30*time.Second)
		defer stop()
		for _, table := range []string{"sync_publication_fences", "sync_external_operations", "sync_episode_control", "participants", "episodes", "spaces"} {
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
		{`insert into tenants(id, name) values($1, 'End lock wait')`, []any{tenantID.Bytes()}},
		{`insert into spaces(id, tenant_id, name, slug, media_plane) values($1, $2, 'End lock wait', $3, 'chalk_sfu')`, []any{spaceID.Bytes(), tenantID.Bytes(), spaceID.String()}},
		{`insert into episodes(id, tenant_id, space_id, status, config_snapshot) values($1, $2, $3, 'active', '{}'::jsonb)`, []any{episodeID.Bytes(), tenantID.Bytes(), spaceID.Bytes()}},
		{`insert into sync_episode_control(tenant_id, space_id, episode_id, folded_state, state_schema_version, state_digest, snapshot_bytes) values($1, $2, $3, '{}'::jsonb, 1, $4, 2)`, []any{tenantID.Bytes(), spaceID.Bytes(), episodeID.Bytes(), make([]byte, 32)}},
		{`insert into participants(id, tenant_id, space_id, episode_id, capabilities, generation, status, role) values($1, $2, $3, $4, '{publishAudio}', 1, 'active', 'collaborator')`, []any{participantID.Bytes(), tenantID.Bytes(), spaceID.Bytes(), episodeID.Bytes()}},
	} {
		if _, err := pool.Exec(ctx, seed.query, seed.args...); err != nil {
			t.Fatalf("seed Episode: %v", err)
		}
	}

	backend := authentication.Principal{Kind: authentication.PrincipalAPIKey, TenantID: tenantID, APIKeyID: newID(), Scopes: []authentication.Scope{authentication.ScopeEpisodesWrite}}
	router := chi.NewRouter()
	policy := authorization.NewTenantPolicy(admissionMemberships{}, admissionTenants{serviceID: "backend"})
	endEpisodeEndpoint(episodes.NewService(postgres.NewEpisodeLifecycleRepository(pool)), policy).Mount(router, RateLimitOptions{})
	end := func() *httptest.ResponseRecorder {
		path := "/tenants/" + tenantID.String() + "/spaces/" + spaceID.String() + "/episodes/" + episodeID.String() + "/end"
		request := httptest.NewRequest(http.MethodPost, path, nil).WithContext(authentication.ContextWithPrincipal(ctx, backend))
		request.Header.Set(idempotencyKeyHeader, "end-"+episodeID.String())
		response := httptest.NewRecorder()
		router.ServeHTTP(response, request)
		return response
	}

	holder, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Rollback(context.Background())
	if _, err := holder.Exec(ctx, `select 1 from participants where id = $1 for update`, participantID.Bytes()); err != nil {
		t.Fatal(err)
	}
	blocked := end()
	if blocked.Code != http.StatusServiceUnavailable || blocked.Header().Get("Retry-After") != "1" || !strings.Contains(blocked.Body.String(), `"service.unavailable"`) {
		t.Fatalf("end while a row is held = %d, Retry-After %q, %s; want 503 service.unavailable after 1 second", blocked.Code, blocked.Header().Get("Retry-After"), blocked.Body.String())
	}
	if err := holder.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if again := end(); again.Code != http.StatusAccepted {
		t.Fatalf("the same request sent again = %d %s, want 202", again.Code, again.Body.String())
	}
}
