package main

import (
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

// The API's Postgres tests run recording-stalled.sql on real attempts. Here the attempt count without media is given.
func TestEachClassThatNothingRecordsHasItsOwnAlert(t *testing.T) {
	ctx, conn := openStateFixture(t, 86400)
	if _, err := conn.Exec(ctx, `ALTER TABLE recording_pipelines ADD COLUMN IF NOT EXISTS stop_requested_at timestamptz;
		ALTER TABLE recording_jobs ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0;
		ALTER TABLE recording_jobs ADD COLUMN attempt_limit integer NOT NULL DEFAULT 10;
		CREATE FUNCTION recording_capture_idle_attempts(job uuid) RETURNS integer LANGUAGE sql STABLE AS 'SELECT attempt_count FROM recording_jobs WHERE id = job'`); err != nil {
		t.Fatal(err)
	}
	stalled := func() []snapshot {
		t.Helper()
		tx, err := conn.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(ctx)
		items, err := collectRecordingStalled(ctx, tx)
		if err != nil {
			t.Fatal(err)
		}
		if items[0].Rule != "recording-stalled" || items[0].Tenant != "" || items[0].Value != 0 {
			t.Fatalf("the first row only says that the rule ran: %+v", items[0])
		}
		return items[1:]
	}
	recording := func(kind, state string, attempts int, stopped bool) {
		t.Helper()
		if _, err := conn.Exec(ctx, `WITH job AS (INSERT INTO recording_jobs(kind, state, attempt_count, tenant_id, recording_id, episode_id)
			VALUES ($1, $2, $3, $4, gen_random_uuid(), gen_random_uuid()) RETURNING recording_id)
			INSERT INTO recording_pipelines(recording_id, tenant_id, stop_requested_at) SELECT recording_id, $4, CASE WHEN $5 THEN now() END FROM job`,
			kind, state, attempts, fixtureTenant, stopped); err != nil {
			t.Fatal(err)
		}
	}

	recording("capture", "pending", 9, false)
	recording("capture", "leased", 10, false) // the tenth attempt still runs
	recording("capture", "pending", 12, true) // the class is over
	recording("render", "pending", 12, false)
	if items := stalled(); len(items) != 0 {
		t.Fatalf("no class has ten failed attempts yet: %+v", items)
	}
	recording("capture", "pending", 10, false)
	recording("capture", "leased", 11, false) // a slow attempt runs
	items := stalled()
	if len(items) != 2 || items[0].Tenant == items[1].Tenant || items[0].Value != 1 {
		t.Fatalf("want one row for each of the two classes: %+v", items)
	}
}

func TestTheStalledRecordingAlertNamesTheRecordingAndSaysWhatToDo(t *testing.T) {
	const recording = "0b9f3c1e-7d2a-4d53-9a53-0a4c5a1f2e11"
	item := snapshot{Rule: ruleRecordingStalled, Tenant: recording, Value: 1}
	formatMessage(&item)
	healthEngineers(&item)
	if !strings.Contains(item.Headline, "not being recorded") || !strings.Contains(item.Summary, "Recording: "+recording) ||
		strings.Contains(item.Summary, "Tenant") || !strings.Contains(item.Engineers, "recording-stalled-runbook.md") {
		t.Fatalf("unhelpful alert: %+v", item)
	}
}
