package main

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// fixtureTenant is the one Tenant every state fixture holds.
const fixtureTenant = "00000000-0000-0000-0000-000000000001"

// openStateFixture gives a connection whose search path is a fresh schema holding just the tables and functions
// state.sql reads. The stub deferred retention is retentionSeconds and a transcription source lasts 6 hours.
func openStateFixture(t *testing.T, retentionSeconds int) (context.Context, *pgx.Conn) {
	t.Helper()
	databaseURL := os.Getenv("CHALK_ALERT_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("requires an isolated CHALK_ALERT_TEST_DATABASE_URL")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close(ctx) })
	ident := pgx.Identifier{fmt.Sprintf("alert_fixture_%d", time.Now().UnixNano())}.Sanitize()
	if _, err := conn.Exec(ctx, "CREATE SCHEMA "+ident); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Exec(ctx, "DROP SCHEMA "+ident+" CASCADE") })
	setup := `SET search_path TO ` + ident + `;
		CREATE TABLE tenants(id uuid PRIMARY KEY, name text NOT NULL);
		CREATE TABLE episodes(id uuid PRIMARY KEY, config_snapshot jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
		CREATE TABLE sync_publication_grant_reservations(tenant_id uuid NOT NULL, episode_id uuid NOT NULL, status text NOT NULL, control_revision bigint, completed_at timestamptz);
		CREATE TABLE recording_pipelines(recording_id uuid PRIMARY KEY, tenant_id uuid NOT NULL, capture_completed_at timestamptz, stop_requested_at timestamptz);
		CREATE TABLE recording_jobs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text NOT NULL, state text NOT NULL,
			tenant_id uuid NOT NULL, recording_id uuid NOT NULL, episode_id uuid NOT NULL, error_code text, error_detail text,
			terminal_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), available_at timestamptz NOT NULL DEFAULT now(),
			attempt_count integer NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now());
		CREATE TABLE sync_recordings(tenant_id uuid NOT NULL, recording_id uuid NOT NULL, status text NOT NULL, failure_code text, completed_at timestamptz);
		CREATE TABLE artifact_jobs(transcript_id uuid, state text NOT NULL, error_code text);
		CREATE TABLE transcriptions(id uuid NOT NULL DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, recording_id uuid NOT NULL, status text NOT NULL,
			updated_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(), source_expires_at timestamptz);
		CREATE TABLE webhook_deliveries(tenant_id uuid NOT NULL, id uuid NOT NULL, state text NOT NULL, terminal_at timestamptz);
		CREATE TABLE recordings(id uuid PRIMARY KEY, failure_code text);
		CREATE TABLE recording_capture_misses(recording_id uuid NOT NULL, error_code text NOT NULL, missed_at timestamptz NOT NULL);
		CREATE FUNCTION recording_deferred_retention_seconds(config jsonb) RETURNS integer LANGUAGE sql AS 'SELECT ` + fmt.Sprint(retentionSeconds) + `';
		CREATE FUNCTION recording_transcription_source_expires_at(recording uuid, captured timestamptz, config jsonb) RETURNS timestamptz LANGUAGE sql STRICT AS 'SELECT captured + interval ''6 hours''';
		INSERT INTO tenants VALUES ('` + fixtureTenant + `', 'Fixture tenant');`
	if _, err := conn.Exec(ctx, setup); err != nil {
		t.Fatal(err)
	}
	return ctx, conn
}
