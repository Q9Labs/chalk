package main

import (
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestEachIncompleteVideoHasItsOwnAlert(t *testing.T) {
	ctx, conn := openStateFixture(t, 86400)
	const (
		lost = "00000000-0000-0000-0000-0000000000a1"
		near = "00000000-0000-0000-0000-0000000000a2"
		both = "00000000-0000-0000-0000-0000000000a3"
		old  = "00000000-0000-0000-0000-0000000000a4"
	)
	if _, err := conn.Exec(ctx, `INSERT INTO recording_capture_misses(recording_id, error_code, missed_at) VALUES
		($1, '55P03', now()), ($1, '55P03', now()), ($2, 'near_limit', now()),
		($3, 'near_limit', now()), ($3, 'limit', now()), ($4, 'limit', now() - interval '16 minutes')`, lost, near, both, old); err != nil {
		t.Fatal(err)
	}
	tx, err := conn.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	items, err := collectRecordingIncomplete(ctx, tx)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, item := range items {
		got = append(got, item.Rule+" "+item.Tenant)
		if (item.Value > 0) != (item.Tenant != "") {
			t.Errorf("only a row that names a Recording alerts: %+v", item)
		}
	}
	want := []string{"recording-incomplete ", "recording-near-limit ", "recording-incomplete " + lost, "recording-near-limit " + near, "recording-incomplete " + both, "recording-near-limit " + both}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("rows %q, want %q", got, want)
	}
}

func TestTheIncompleteVideoAlertsNameTheRecordingAndTheRunbook(t *testing.T) {
	const recording = "0b9f3c1e-7d2a-4d53-9a53-0a4c5a1f2e11"
	for rule, headline := range map[string]string{ruleRecordingIncomplete: "missing something", ruleRecordingNearLimit: "close to a limit"} {
		item := snapshot{Rule: rule, Tenant: recording, Value: 1}
		formatMessage(&item)
		healthEngineers(&item)
		if !strings.Contains(item.Headline, headline) || !strings.Contains(item.Summary, "Recording: "+recording) ||
			strings.Contains(item.Summary, "Tenant") || !strings.Contains(item.Engineers, "recording-incomplete-runbook.md") {
			t.Errorf("unhelpful alert: %+v", item)
		}
	}
}
