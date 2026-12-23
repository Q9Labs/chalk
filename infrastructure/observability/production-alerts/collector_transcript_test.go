package main

import (
	"strings"
	"testing"
)

// On 21 December 2026 the speech provider refused every chunk for seven hours. The alert fired, but named no cause.
func TestALateTranscriptNamesAProviderThatRefusesItsAudio(t *testing.T) {
	ctx, conn := openStateFixture(t, 0)
	late := func(chunkState, code string) {
		t.Helper()
		if _, err := conn.Exec(ctx, `WITH transcript AS (
				INSERT INTO transcriptions(tenant_id, recording_id, status, created_at, source_expires_at)
				VALUES ($1, gen_random_uuid(), 'transcribing', now() - interval '31 minutes', now() + interval '1 day') RETURNING id)
			INSERT INTO artifact_jobs(transcript_id, state, error_code) SELECT id, $2, NULLIF($3, '') FROM transcript`, fixtureTenant, chunkState, code); err != nil {
			t.Fatal(err)
		}
	}
	read := func() snapshot {
		t.Helper()
		item := snapshot{Rule: ruleTranscript, Tenant: fixtureTenant}
		if err := conn.QueryRow(ctx, "SELECT name, items, expires_at, unknown_expiry, refused FROM ("+strings.TrimSuffix(strings.TrimSpace(stateSQL), ";")+
			") state(rule, tenant, name, items, expires_at, unknown_expiry, refused) WHERE rule = 'transcript' AND tenant = $1", fixtureTenant).
			Scan(&item.TenantName, &item.Value, &item.ExpiresAt, &item.UnknownExpiry, &item.Refused); err != nil {
			t.Fatal(err)
		}
		formatMessage(&item)
		return item
	}

	late("pending", "provider_unavailable")
	late("completed", "provider_rate_limited")
	if item := read(); item.Value != 2 || item.Refused != 0 || strings.Contains(item.Headline, "refusing") {
		t.Fatalf("no unfinished chunk is refused for quota, got %+v", item)
	}
	late("retryable", "provider_rate_limited")
	late("pending", "provider_payment_required")
	item := read()
	if item.Value != 4 || item.Refused != 2 || !strings.Contains(item.Headline, "speech provider is refusing") ||
		!strings.Contains(item.Summary, "continue by themselves") || !strings.Contains(item.Next, "credit, key limit") || !strings.Contains(item.Next, "expires at") {
		t.Fatalf("two of four late transcripts wait on the provider, got %+v", item)
	}
	late("pending", "provider_rate_limited")
	if next := read(); next.Headline+next.Summary != item.Headline+item.Summary {
		t.Fatalf("one more refused transcript changed the text, which pages again: %q", next.Summary)
	}
}
