package postgres

import (
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/artifactpolicy"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/webhooks"
)

// A Space update that changes only fields outside the webhook contract is stored and sends no Event.
func TestUpdateSpaceStoresUncarriedPolicyChangeWithoutWebhook(t *testing.T) {
	pool := settingsPool(t)
	own := mediaplane.ProviderChalkSFU.SettingName()
	tenant, space := seedSettingsSpace(t, pool, nil, &own, own)
	protector, err := webhooks.NewAESGCMProtector(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	webhookRepository := NewWebhookRepository(pool, protector)
	if _, err := webhookRepository.Create(t.Context(), webhooks.CreateInput{
		TenantID: tenant, Name: "Space updates", URL: "https://example.com/space-updated", Enabled: true, APIVersion: 1,
		EventTypes: []string{string(webhooks.EventSpaceUpdated)}, IdempotencyKey: "create-space-updated-01",
	}); err != nil {
		t.Fatal(err)
	}
	repository := NewSpaceRepository(sqlc.New(pool), pool)
	recording := artifactpolicy.RecordingManual
	transcription := artifactpolicy.TranscriptionDisabled

	updated, err := repository.UpdateSpace(t.Context(), tenant, space, spaces.UpdateSpaceInput{
		RecordingPolicy:     spaces.OptionalRecordingPolicy{Set: true, Value: &recording},
		TranscriptionPolicy: spaces.OptionalTranscriptionPolicy{Set: true, Value: &transcription},
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated.RecordingPolicy != recording || updated.TranscriptionPolicy != transcription {
		t.Fatalf("updated policies = %q/%q, want %q/%q", updated.RecordingPolicy, updated.TranscriptionPolicy, recording, transcription)
	}
	stored, err := repository.GetSpace(t.Context(), tenant, space)
	if err != nil {
		t.Fatal(err)
	}
	if stored.RecordingPolicy != recording || stored.TranscriptionPolicy != transcription {
		t.Fatalf("stored policies = %q/%q, want %q/%q", stored.RecordingPolicy, stored.TranscriptionPolicy, recording, transcription)
	}
	var events int
	if err := pool.QueryRow(t.Context(), `select count(*) from webhook_events where tenant_id=$1 and event_name='space.updated'`, tenant.Bytes()).Scan(&events); err != nil {
		t.Fatal(err)
	}
	if events != 0 {
		t.Fatalf("space.updated events = %d, want 0 until the contract carries policy fields", events)
	}
}
