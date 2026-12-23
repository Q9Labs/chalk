package main

import (
	"strings"
	"testing"
)

// The API marks a Recording nothing_to_record when nobody had a microphone, camera or screen on. Every other capture
// that ends without a recording pages, whatever its code.
func TestOnlyACaptureWithSomethingToRecordAlerts(t *testing.T) {
	ctx, conn := openStateFixture(t, 0)
	recordingAlerts := func() int {
		t.Helper()
		var count int
		if err := conn.QueryRow(ctx, "SELECT items FROM ("+strings.TrimSuffix(strings.TrimSpace(stateSQL), ";")+") state(rule, tenant, name, items) WHERE rule = 'recording' AND tenant = $1", fixtureTenant).Scan(&count); err != nil {
			t.Fatal(err)
		}
		return count
	}
	failCapture := func(jobCode, recordingCode string) {
		t.Helper()
		if _, err := conn.Exec(ctx, `WITH recording AS (INSERT INTO recordings VALUES (gen_random_uuid(), $3) RETURNING id)
			INSERT INTO recording_jobs(kind, state, tenant_id, recording_id, episode_id, error_code, terminal_at)
			SELECT 'capture', 'terminal_failure', $1, id, gen_random_uuid(), $2, now() FROM recording`, fixtureTenant, jobCode, recordingCode); err != nil {
			t.Fatal(err)
		}
	}
	failCapture("capture_empty", "nothing_to_record")
	failCapture("capture_stopped_before_completion", "nothing_to_record")
	if got := recordingAlerts(); got != 0 {
		t.Fatalf("a call nobody brought media into must not alert: %d", got)
	}
	for count, code := range []string{"capture_empty", "capture_stopped_before_completion", "lease_expired"} {
		failCapture(code, code)
		if got := recordingAlerts(); got != count+1 {
			t.Fatalf("a capture lost as %s must alert: %d alerts, want %d", code, got, count+1)
		}
	}
}
