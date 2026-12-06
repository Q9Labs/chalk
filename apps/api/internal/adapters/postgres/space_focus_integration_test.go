package postgres

import (
	"encoding/json"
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
		Focus: spaces.OptionalFocusSettings{Set: true, Value: &spaces.FocusSettings{Enabled: false}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Focus.Enabled {
		t.Fatal("the update answered with Focus on")
	}
	stored, err := repository.GetSpace(t.Context(), tenant, space)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Focus.Enabled {
		t.Fatal("the Space stored Focus on")
	}
}

// A Space created without a Focus setting starts with Focus on; an explicit choice wins.
func TestCreateSpaceTurnsFocusOnByDefault(t *testing.T) {
	pool := settingsPool(t)
	own := mediaplane.ProviderChalkSFU.SettingName()
	tenant, _ := seedSettingsSpace(t, pool, nil, &own, own)
	mustExec(t, pool, `insert into tenant_artifact_policies (tenant_id) values ($1)`, tenant.Bytes())
	// Cleanups run last-in first-out, so the create reservations go before the Spaces they point at.
	t.Cleanup(func() { mustExec(t, pool, `delete from space_create_requests where tenant_id=$1`, tenant.Bytes()) })
	repository := NewSpaceRepository(sqlc.New(pool), pool)
	service := spaces.NewService(repository)
	request, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}

	created, err := service.CreateSpace(t.Context(), spaces.CreateSpaceInput{
		TenantID: tenant, Name: "Focus default", Slug: "focus-default-" + request.String(),
		MediaPlane: own, AdmissionPolicy: json.RawMessage(`{"mode":"open"}`),
		DefaultEpisodeDurationSeconds: 3600, MaximumEpisodeDurationSeconds: 86400, LingerWindowSeconds: 60,
		RequestKey: request.String(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !created.Focus.Enabled {
		t.Fatal("a new Space started with Focus off")
	}

	chosen, err := service.CreateSpace(t.Context(), spaces.CreateSpaceInput{
		TenantID: tenant, Name: "Focus chosen off", Slug: "focus-off-" + request.String(),
		MediaPlane: own, AdmissionPolicy: json.RawMessage(`{"mode":"open"}`),
		Focus:                         &spaces.FocusSettings{Enabled: false},
		DefaultEpisodeDurationSeconds: 3600, MaximumEpisodeDurationSeconds: 86400, LingerWindowSeconds: 60,
		RequestKey: "off-" + request.String(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if chosen.Focus.Enabled {
		t.Fatal("a Space created with Focus off started with it on")
	}
}
