package main

import (
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestARecordingThatDoesNotFinishAlertsFifteenMinutesAfterItsStop(t *testing.T) {
	ctx, conn := openStateFixture(t, 86400)
	unfinished := func() int64 {
		t.Helper()
		tx, err := conn.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(ctx)
		item, err := collectRecordingFinish(ctx, tx)
		if err != nil {
			t.Fatal(err)
		}
		if item.Rule != "recording-finish" || item.Tenant != "" || item.TenantName != "" {
			t.Fatalf("the row must carry its rule and no Tenant: %+v", item)
		}
		return item.Value
	}
	recording := func(kind, state, stoppedAgo string, completed bool) {
		t.Helper()
		if _, err := conn.Exec(ctx, `WITH job AS (INSERT INTO recording_jobs(kind, state, tenant_id, recording_id, episode_id)
			VALUES ($1, $2, $3, gen_random_uuid(), gen_random_uuid()) RETURNING recording_id)
			INSERT INTO recording_pipelines(recording_id, tenant_id, stop_requested_at, capture_completed_at)
			SELECT recording_id, $3, now() - nullif($4, '')::interval, CASE WHEN $5 THEN now() END FROM job`,
			kind, state, fixtureTenant, stoppedAgo, completed); err != nil {
			t.Fatal(err)
		}
	}

	recording("capture", "leased", "", false)                  // still recording
	recording("capture", "retryable_failure", "14 min", false) // a fault that may pass
	recording("capture", "succeeded", "2 hours", true)
	recording("render", "pending", "2 hours", true)
	recording("capture", "terminal_failure", "25 hours", false) // the recording rule pages for it
	if count := unfinished(); count != 0 {
		t.Fatalf("running, fresh, finished and failed Recordings count as unfinished: %d", count)
	}
	recording("capture", "retryable_failure", "16 min", false)
	recording("capture", "pending", "3 hours", false)
	if count := unfinished(); count != 2 {
		t.Fatalf("two Recordings did not finish within 15 minutes of their stop, got %d", count)
	}
}

func TestTheUnfinishedRecordingAlertSaysWhatToDo(t *testing.T) {
	item := snapshot{Rule: ruleRecordingFinish, Value: 1}
	formatMessage(&item)
	healthEngineers(&item)
	if !strings.Contains(item.Headline, "has not finished") || !strings.Contains(item.Engineers, "recording-finish-runbook.md") || strings.Contains(item.Summary, "Tenant") {
		t.Fatalf("unhelpful alert: %+v", item)
	}
}
