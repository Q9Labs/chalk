package main

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func TestUnclaimedRenderAndTranscriptionWorkAlertsAfterThirtyMinutes(t *testing.T) {
	databaseURL := os.Getenv("CHALK_ALERT_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("requires an isolated CHALK_ALERT_TEST_DATABASE_URL")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	ident := pgx.Identifier{fmt.Sprintf("alert_fixture_%d", time.Now().UnixNano())}.Sanitize()
	if _, err := conn.Exec(ctx, "CREATE SCHEMA "+ident); err != nil {
		t.Fatal(err)
	}
	defer conn.Exec(ctx, "DROP SCHEMA "+ident+" CASCADE")
	const tenant = "00000000-0000-0000-0000-000000000001"
	setup := `SET search_path TO ` + ident + `;
		CREATE TABLE tenants(id uuid PRIMARY KEY, name text NOT NULL);
		CREATE TABLE episodes(id uuid PRIMARY KEY, config_snapshot jsonb NOT NULL DEFAULT '{}');
		CREATE TABLE recording_pipelines(recording_id uuid PRIMARY KEY, tenant_id uuid NOT NULL, capture_completed_at timestamptz);
		CREATE TABLE recording_jobs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text NOT NULL, state text NOT NULL,
			tenant_id uuid NOT NULL, recording_id uuid NOT NULL, episode_id uuid NOT NULL, error_code text,
			terminal_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), available_at timestamptz NOT NULL DEFAULT now());
		CREATE TABLE sync_recordings(tenant_id uuid NOT NULL, recording_id uuid NOT NULL, status text NOT NULL);
		CREATE TABLE transcriptions(tenant_id uuid NOT NULL, recording_id uuid NOT NULL, status text NOT NULL,
			updated_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(), source_expires_at timestamptz);
		CREATE TABLE webhook_deliveries(tenant_id uuid NOT NULL, id uuid NOT NULL, state text NOT NULL, terminal_at timestamptz);
		CREATE TABLE participant_media_sessions(tenant_id uuid NOT NULL, episode_id uuid NOT NULL, connection_id text NOT NULL, connected boolean NOT NULL);
		CREATE FUNCTION recording_deferred_retention_seconds(config jsonb) RETURNS integer LANGUAGE sql AS 'SELECT 0';
		INSERT INTO tenants VALUES ('` + tenant + `', 'Fixture tenant');`
	if _, err := conn.Exec(ctx, setup); err != nil {
		t.Fatal(err)
	}
	unclaimed := func() (int64, *time.Time) {
		t.Helper()
		var items int64
		var expires *time.Time
		if err := conn.QueryRow(ctx, "SELECT items, expires_at FROM ("+strings.TrimSuffix(strings.TrimSpace(stateSQL), ";")+") state(rule, tenant, name, items, expires_at, unknown_expiry) WHERE rule = 'unclaimed-work' AND tenant = $1", tenant).Scan(&items, &expires); err != nil {
			t.Fatal(err)
		}
		return items, expires
	}
	job := func(kind, state, availableAgo string) string {
		t.Helper()
		var recording string
		if err := conn.QueryRow(ctx, `INSERT INTO recording_jobs(kind, state, tenant_id, recording_id, episode_id, available_at)
			VALUES ($1, $2, $3, gen_random_uuid(), gen_random_uuid(), now() - $4::interval) RETURNING recording_id::text`, kind, state, tenant, availableAgo).Scan(&recording); err != nil {
			t.Fatal(err)
		}
		return recording
	}

	job("transcription", "pending", "29 minutes")
	job("render", "leased", "3 hours")
	job("capture", "pending", "3 hours")
	job("render", "terminal_failure", "3 hours")
	if items, _ := unclaimed(); items != 0 {
		t.Fatalf("fresh, claimed, capture and finished jobs must not count as unclaimed work: %d", items)
	}
	transcription := job("transcription", "pending", "31 minutes")
	sourceExpiry := time.Now().Add(6 * time.Hour).UTC().Truncate(time.Second)
	if _, err := conn.Exec(ctx, "INSERT INTO transcriptions(tenant_id, recording_id, status, source_expires_at) VALUES ($1, $2, 'preparing', $3)", tenant, transcription, sourceExpiry); err != nil {
		t.Fatal(err)
	}
	job("render", "retryable_failure", "2 hours")
	items, expires := unclaimed()
	if items != 2 {
		t.Fatalf("a transcription and a render job waiting past 30 minutes must both count: %d", items)
	}
	if expires == nil || !expires.Equal(sourceExpiry) {
		t.Fatalf("unclaimed work must carry the earliest known source expiry %s, got %v", sourceExpiry, expires)
	}
}
