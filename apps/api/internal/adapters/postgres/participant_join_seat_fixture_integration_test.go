package postgres

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// joiningSeat is an active Episode and one participant's admission request, which a page can repeat.
type joiningSeat struct {
	ctx        context.Context
	pool       *pgxpool.Pool
	repository EpisodeLifecycleRepository
	input      episodes.AdmitParticipantInput
}

func (s joiningSeat) admit(t *testing.T) episodes.Admission {
	t.Helper()
	admission, err := episodes.NewService(s.repository).AdmitParticipant(s.ctx, s.input)
	if err != nil {
		t.Fatalf("admit participant: %v", err)
	}
	return admission
}

func newJoiningSeat(t *testing.T) joiningSeat {
	t.Helper()
	if testing.Short() {
		t.Skip("postgres integration")
	}
	databaseURL := os.Getenv(config.DatabaseURL)
	if databaseURL == "" {
		databaseURL = config.DefaultDatabaseURL
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := pool.Ping(ctx); err != nil {
		t.Skipf("postgres unavailable: %v", err)
	}

	tenantID, spaceID, episodeID, participantID := accountTenantIntegrationID(t), accountTenantIntegrationID(t), accountTenantIntegrationID(t), accountTenantIntegrationID(t)
	journeyID := accountTenantIntegrationID(t)
	ctx = observability.ContextWithJourneyID(ctx, journeyID)
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 30*time.Second)
		defer stop()
		for _, remove := range []struct {
			query string
			id    utilities.ID
		}{
			{`delete from participant_media_refreshes where tenant_id = $1`, tenantID},
			{`delete from sync_lifecycle_intents where tenant_id = $1`, tenantID},
			{`delete from observability_journey_events where journey_id = $1`, journeyID},
			{`delete from participant_join_seats where tenant_id = $1`, tenantID},
			{`delete from participants where tenant_id = $1`, tenantID},
			{`delete from sync_episode_control where tenant_id = $1`, tenantID},
			{`delete from episodes where tenant_id = $1`, tenantID},
			{`delete from spaces where tenant_id = $1`, tenantID},
			{`delete from tenants where id = $1`, tenantID},
		} {
			if _, err := pool.Exec(cleanup, remove.query, remove.id.Bytes()); err != nil {
				t.Errorf("clean up joining participant fixture: %v", err)
			}
		}
	})
	for _, seed := range []struct {
		query string
		args  []any
	}{
		{`insert into tenants(id, name) values($1, 'Joining refresh')`, []any{tenantID.Bytes()}},
		{`insert into spaces(id, name, tenant_id, slug, media_plane) values($1, 'Joining refresh', $2, $3, $4)`, []any{spaceID.Bytes(), tenantID.Bytes(), "joining-refresh-" + spaceID.String(), string(mediaplane.ProviderChalkSFU)}},
		{`insert into episodes(id, status, space_id, tenant_id, config_snapshot) values($1, 'active', $2, $3, '{"roles":{"collaborator":["publishAudio"]},"admission_policy":{"mode":"open"}}'::jsonb)`, []any{episodeID.Bytes(), spaceID.Bytes(), tenantID.Bytes()}},
		{`insert into sync_episode_control(tenant_id, space_id, episode_id, folded_state, state_schema_version, state_digest, snapshot_bytes) values($1, $2, $3, '{}'::jsonb, 1, $4, 2)`, []any{tenantID.Bytes(), spaceID.Bytes(), episodeID.Bytes(), make([]byte, 32)}},
	} {
		if _, err := pool.Exec(ctx, seed.query, seed.args...); err != nil {
			t.Fatalf("seed Episode: %v", err)
		}
	}

	return joiningSeat{ctx: ctx, pool: pool, repository: NewEpisodeLifecycleRepository(pool), input: episodes.AdmitParticipantInput{
		Admission: episodes.AdmissionDirect, TenantID: tenantID, SpaceID: spaceID, EpisodeID: episodeID, ParticipantID: participantID,
		Name: "Joining participant", Role: "collaborator", Request: episodes.Request{Key: accountTenantIntegrationID(t).String()},
	}}
}
