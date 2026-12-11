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

func TestASilentCallsCaptureFailureDoesNotAlert(t *testing.T) {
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
			tenant_id uuid NOT NULL, recording_id uuid NOT NULL, episode_id uuid NOT NULL, error_code text, error_detail text,
			terminal_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), available_at timestamptz NOT NULL DEFAULT now());
		CREATE TABLE sync_recordings(tenant_id uuid NOT NULL, recording_id uuid NOT NULL, status text NOT NULL);
		CREATE TABLE transcriptions(tenant_id uuid NOT NULL, recording_id uuid NOT NULL, status text NOT NULL,
			updated_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(), source_expires_at timestamptz);
		CREATE TABLE webhook_deliveries(tenant_id uuid NOT NULL, id uuid NOT NULL, state text NOT NULL, terminal_at timestamptz);
		CREATE TABLE participant_media_sessions(tenant_id uuid NOT NULL, episode_id uuid NOT NULL, connection_id text NOT NULL, connected boolean NOT NULL);
		CREATE TABLE sync_publication_grant_reservations(tenant_id uuid NOT NULL, episode_id uuid NOT NULL, status text NOT NULL, control_revision bigint);
		CREATE FUNCTION recording_deferred_retention_seconds(config jsonb) RETURNS integer LANGUAGE sql AS 'SELECT 0'; CREATE FUNCTION recording_transcription_source_expires_at(recording uuid, captured timestamptz, config jsonb) RETURNS timestamptz LANGUAGE sql STRICT AS 'SELECT captured + interval ''6 hours''';
		INSERT INTO tenants VALUES ('` + tenant + `', 'Fixture tenant');`
	if _, err := conn.Exec(ctx, setup); err != nil {
		t.Fatal(err)
	}
	recordingAlerts := func() int {
		var count int
		if err := conn.QueryRow(ctx, "SELECT count(*) FROM ("+strings.TrimSuffix(strings.TrimSpace(stateSQL), ";")+") state(rule, tenant, name, items, expires_at, unknown_expiry) WHERE rule = 'recording' AND items > 0").Scan(&count); err != nil {
			t.Fatal(err)
		}
		return count
	}
	failCapture := func(episode, code, detail string) {
		if _, err := conn.Exec(ctx, `INSERT INTO recording_jobs(kind, state, tenant_id, recording_id, episode_id, error_code, error_detail, terminal_at)
			VALUES ('capture', 'terminal_failure', $1, gen_random_uuid(), $2, NULLIF($3, ''), NULLIF($4, ''), now())`, tenant, episode, code, detail); err != nil {
			t.Fatal(err)
		}
	}
	capture := func(episode, code string) { failCapture(episode, code, "") }
	forget := func(episode string) {
		if _, err := conn.Exec(ctx, "DELETE FROM recording_jobs WHERE episode_id = $1", episode); err != nil {
			t.Fatal(err)
		}
	}
	const (
		emptyAbandoned  = "00000000-0000-0000-0000-0000000000a1"
		emptyWithMedia  = "00000000-0000-0000-0000-0000000000a2"
		otherFailure    = "00000000-0000-0000-0000-0000000000a3"
		silentUnclaimed = "00000000-0000-0000-0000-0000000000a4"
		mediaUnclaimed  = "00000000-0000-0000-0000-0000000000a5"
		// The exact marker recovery writes for a capture stopped before any recorder claimed it.
		stoppedBeforeClaim = "stage=capture_start outcome=stopped_before_claim error_class=none"
	)
	capture(emptyAbandoned, "capture_empty")
	if _, err := conn.Exec(ctx, "INSERT INTO participant_media_sessions VALUES ($1, $2, 'c1', false)", tenant, emptyAbandoned); err != nil {
		t.Fatal(err)
	}
	if got := recordingAlerts(); got != 0 {
		t.Fatalf("an empty capture whose participants never connected media must not alert: %d", got)
	}
	capture(emptyWithMedia, "capture_empty")
	if _, err := conn.Exec(ctx, "INSERT INTO participant_media_sessions VALUES ($1, $2, 'c1', true)", tenant, emptyWithMedia); err != nil {
		t.Fatal(err)
	}
	if got := recordingAlerts(); got != 1 {
		t.Fatalf("an empty capture that carried participant media must alert: %d", got)
	}
	forget(emptyWithMedia)
	// A pending publication never reached the media plane, so the call is still silent.
	failCapture(silentUnclaimed, "capture_stopped_before_completion", stoppedBeforeClaim)
	if _, err := conn.Exec(ctx, "INSERT INTO sync_publication_grant_reservations VALUES ($1, $2, 'pending', NULL)", tenant, silentUnclaimed); err != nil {
		t.Fatal(err)
	}
	if got := recordingAlerts(); got != 0 {
		t.Fatalf("a capture stopped before its claim in a call nobody published in must not alert: %d", got)
	}
	failCapture(mediaUnclaimed, "capture_stopped_before_completion", stoppedBeforeClaim)
	if _, err := conn.Exec(ctx, "INSERT INTO sync_publication_grant_reservations VALUES ($1, $2, 'confirmed', 3)", tenant, mediaUnclaimed); err != nil {
		t.Fatal(err)
	}
	if got := recordingAlerts(); got != 1 {
		t.Fatalf("a published call whose capture no recorder claimed must alert: %d", got)
	}
	forget(mediaUnclaimed)
	failCapture(otherFailure, "capture_stopped_before_completion", "stage=capture_stop outcome=unconfirmed error_class=unknown")
	if got := recordingAlerts(); got != 1 {
		t.Fatalf("a capture stopped after its claim must alert even with no media: %d", got)
	}
	forget(otherFailure)
	capture(otherFailure, "lease_expired")
	if got := recordingAlerts(); got != 1 {
		t.Fatalf("every other terminal capture failure must alert even with no media: %d", got)
	}
}
