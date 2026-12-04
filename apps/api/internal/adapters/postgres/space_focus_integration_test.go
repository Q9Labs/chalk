package postgres

import (
	"bytes"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// A Space update that changes only Focus is stored, though the webhook contract has no field for it.
func TestUpdateSpaceStoresFocusOnItsOwn(t *testing.T) {
	pool := settingsPool(t)
	own := mediaplane.ProviderChalkSFU.SettingName()
	tenant, space := seedSettingsSpace(t, pool, nil, &own, own)
	repository := NewSpaceRepository(sqlc.New(pool), pool)

	updated, err := repository.UpdateSpace(t.Context(), tenant, space, spaces.UpdateSpaceInput{
		Focus: spaces.OptionalFocusSettings{Set: true, Value: &spaces.FocusSettings{Enabled: true}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !updated.Focus.Enabled {
		t.Fatal("the update answered with Focus off")
	}
	stored, err := repository.GetSpace(t.Context(), tenant, space)
	if err != nil {
		t.Fatal(err)
	}
	if !stored.Focus.Enabled {
		t.Fatal("the Space stored Focus off")
	}
}

// A mixed update emits only the Focus-adjacent fields installed webhook SDKs already understand.
func TestUpdateSpaceWebhookOmitsUncarriedFocusField(t *testing.T) {
	pool := settingsPool(t)
	own := mediaplane.ProviderChalkSFU.SettingName()
	tenant, space := seedSettingsSpace(t, pool, nil, &own, own)
	createSpaceUpdatedEndpoint(t, pool, tenant)
	repository := NewSpaceRepository(sqlc.New(pool), pool)
	name := "Focus webhook proof"

	if _, err := repository.UpdateSpace(t.Context(), tenant, space, spaces.UpdateSpaceInput{
		Name:  utilities.OptionalString{Set: true, Value: &name},
		Focus: spaces.OptionalFocusSettings{Set: true, Value: &spaces.FocusSettings{Enabled: true}},
	}); err != nil {
		t.Fatal(err)
	}
	var body []byte
	if err := pool.QueryRow(t.Context(), `select body from webhook_events where tenant_id=$1 and event_name='space.updated'`, tenant.Bytes()).Scan(&body); err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(body, []byte(`"changed_fields":["name"]`)) || bytes.Contains(body, []byte(`"focus"`)) {
		t.Fatalf("space.updated body = %s, want only name in changed_fields", body)
	}
}
