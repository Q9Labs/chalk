package main

import (
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestAClassWithoutARecorderAlertsAfterThreeMinutes(t *testing.T) {
	ctx, conn := openStateFixture(t, 86400)
	counts := func() (waiting, refused int64) {
		t.Helper()
		tx, err := conn.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(ctx)
		items, err := collectRecordingWaiting(ctx, tx)
		if err != nil {
			t.Fatal(err)
		}
		if len(items) != 2 || items[0].Rule != "recording-waiting" || items[1].Rule != "recording-refused" || items[0].Tenant+items[1].Tenant != "" {
			t.Fatalf("both rows must be there, each with its rule and no Tenant: %+v", items)
		}
		return items[0].Value, items[1].Value
	}
	type class struct {
		mode, askedAgo, mediaAgo string // mediaAgo is empty while nobody has a microphone, camera or screen on
		state                    string // the capture job's, pending when empty
		attempts                 int
		lostAgo                  string // when the last recorder let go
		dueIn                    string // when the next attempt may start, at once when empty
		ended                    bool
	}
	run := func(c class) {
		t.Helper()
		if _, err := conn.Exec(ctx, `WITH episode AS (INSERT INTO episodes(id, status, config_snapshot)
				VALUES (gen_random_uuid(), CASE WHEN $1 THEN 'ending' ELSE 'active' END, jsonb_build_object('artifact_policy', jsonb_build_object('recording', jsonb_build_object('mode', $2::text)))) RETURNING id),
			media AS (INSERT INTO sync_publication_grant_reservations(tenant_id, episode_id, status, control_revision, completed_at)
				SELECT $3, id, 'confirmed', 1, now() - nullif($4::text, '')::interval FROM episode WHERE $4 <> ''),
			job AS (INSERT INTO recording_jobs(kind, state, tenant_id, recording_id, episode_id, attempt_count, created_at, updated_at, available_at)
				SELECT 'capture', coalesce(nullif($5, ''), 'pending'), $3, gen_random_uuid(), id, $6, now() - $7::interval, now() - coalesce(nullif($8::text, '')::interval, $7::interval),
					coalesce(now() + nullif($9::text, '')::interval, now() - coalesce(nullif($8::text, '')::interval, $7::interval)) FROM episode RETURNING recording_id)
			INSERT INTO recording_pipelines(recording_id, tenant_id, stop_requested_at) SELECT recording_id, $3, CASE WHEN $1 THEN now() END FROM job`,
			c.ended, c.mode, fixtureTenant, c.mediaAgo, c.state, c.attempts, c.askedAgo, c.lostAgo, c.dueIn); err != nil {
			t.Fatal(err)
		}
	}
	refuse := func(code, ago string) {
		t.Helper()
		if _, err := conn.Exec(ctx, `INSERT INTO sync_recordings(tenant_id, recording_id, status, failure_code, completed_at)
			VALUES ($1, gen_random_uuid(), 'failed', $2, now() - $3::interval)`, fixtureTenant, code, ago); err != nil {
			t.Fatal(err)
		}
	}

	run(class{mode: "automatic", askedAgo: "2 min", mediaAgo: "2 min"})                                 // a machine is still starting
	run(class{mode: "automatic", askedAgo: "1 hour"})                                                   // nobody has anything on yet
	run(class{mode: "automatic", askedAgo: "1 hour", mediaAgo: "1 min"})                                // the first microphone just came on
	run(class{mode: "automatic", askedAgo: "1 hour", mediaAgo: "1 hour", state: "leased", attempts: 1}) // recording
	run(class{mode: "manual", askedAgo: "1 hour", mediaAgo: "1 hour", attempts: 1, lostAgo: "30 sec"})  // about to be retried
	run(class{mode: "manual", askedAgo: "1 hour", attempts: 10, lostAgo: "4 min", dueIn: "1 min"})      // rests between two slow attempts
	run(class{mode: "automatic", askedAgo: "1 hour", mediaAgo: "1 hour", ended: true})                  // over
	run(class{mode: "automatic", askedAgo: "1 hour", mediaAgo: "1 hour", state: "terminal_failure"})    // the recording rule pages for it
	refuse("recording_capacity_unavailable", "16 min")
	refuse("capture_attempt_failed", "1 min")
	if waiting, refused := counts(); waiting != 0 || refused != 0 {
		t.Fatalf("classes that wait normally, record or are over count as %d waiting and %d refused", waiting, refused)
	}

	run(class{mode: "automatic", askedAgo: "1 hour", mediaAgo: "4 min"})
	run(class{mode: "manual", askedAgo: "4 min"})
	run(class{mode: "automatic", askedAgo: "1 hour", mediaAgo: "1 hour", state: "retryable_failure", attempts: 2, lostAgo: "4 min"})
	refuse("recording_capacity_unavailable", "14 min")
	if waiting, refused := counts(); waiting != 3 || refused != 1 {
		t.Fatalf("three classes wait too long and one was refused, got %d and %d", waiting, refused)
	}
}

func TestTheAlertsForAClassWithoutARecorderSayWhatToDo(t *testing.T) {
	for rule, headline := range map[string]string{ruleRecordingWaiting: "no recorder has taken it", ruleRecordingRefused: "refused its recording"} {
		item := snapshot{Rule: rule, Value: 1}
		formatMessage(&item)
		healthEngineers(&item)
		if !strings.Contains(item.Headline, headline) || !strings.Contains(item.Engineers, rule+"; follow recording-waiting-runbook.md") || strings.Contains(item.Summary, "Tenant") {
			t.Fatalf("unhelpful alert: %+v", item)
		}
	}
}
