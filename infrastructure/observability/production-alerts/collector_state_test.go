package main

import (
	"strings"
	"testing"
)

func TestASilentCallsCaptureFailureDoesNotAlert(t *testing.T) {
	ctx, conn := openStateFixture(t, 0)
	const tenant = fixtureTenant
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
	recordingMode := func(episode, mode string) {
		if _, err := conn.Exec(ctx, `INSERT INTO episodes(id, config_snapshot) VALUES ($1, jsonb_build_object('artifact_policy', jsonb_build_object('recording', jsonb_build_object('mode', $2::text))))`, episode, mode); err != nil {
			t.Fatal(err)
		}
	}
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
		manualUnclaimed = "00000000-0000-0000-0000-0000000000a6"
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
	recordingMode(silentUnclaimed, "automatic")
	failCapture(silentUnclaimed, "capture_stopped_before_completion", stoppedBeforeClaim)
	if _, err := conn.Exec(ctx, "INSERT INTO sync_publication_grant_reservations VALUES ($1, $2, 'pending', NULL)", tenant, silentUnclaimed); err != nil {
		t.Fatal(err)
	}
	if got := recordingAlerts(); got != 0 {
		t.Fatalf("a capture stopped before its claim in a call nobody published in must not alert: %d", got)
	}
	recordingMode(mediaUnclaimed, "automatic")
	failCapture(mediaUnclaimed, "capture_stopped_before_completion", stoppedBeforeClaim)
	if _, err := conn.Exec(ctx, "INSERT INTO sync_publication_grant_reservations VALUES ($1, $2, 'confirmed', 3)", tenant, mediaUnclaimed); err != nil {
		t.Fatal(err)
	}
	if got := recordingAlerts(); got != 1 {
		t.Fatalf("a published call whose capture no recorder claimed must alert: %d", got)
	}
	forget(mediaUnclaimed)
	// A recording someone asked for is claimable at once, publication or not, so its going unclaimed pages.
	recordingMode(manualUnclaimed, "manual")
	failCapture(manualUnclaimed, "capture_stopped_before_completion", stoppedBeforeClaim)
	if got := recordingAlerts(); got != 1 {
		t.Fatalf("a requested recording no recorder claimed must alert even in a silent call: %d", got)
	}
	forget(manualUnclaimed)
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
