package postgres

import (
	"errors"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// The pooled repository is the production path: it emits webhooks around the write.
func TestUpdateSpaceWithWebhookReportsSlugConflict(t *testing.T) {
	pool := settingsPool(t)
	plane := mediaplane.ProviderChalkSFU.SettingName()
	tenant, first := seedSettingsSpace(t, pool, nil, &plane, plane)
	other := accountTenantIntegrationID(t)
	mustExec(t, pool, `insert into spaces (id,tenant_id,name,slug,media_plane) values ($1,$2,'Space update proof','space-update-proof',$3)`, other.Bytes(), tenant.Bytes(), plane)
	repository := NewSpaceRepository(sqlc.New(pool), pool)
	existing, err := repository.GetSpace(t.Context(), tenant, first)
	if err != nil {
		t.Fatal(err)
	}

	taken := existing.Slug
	_, err = repository.UpdateSpace(t.Context(), tenant, other, spaces.UpdateSpaceInput{
		Slug: utilities.OptionalString{Set: true, Value: &taken},
	})
	if !errors.Is(err, spaces.ErrSpaceSlugAlreadyUsed) {
		t.Fatalf("update with a taken slug = %v, want %v", err, spaces.ErrSpaceSlugAlreadyUsed)
	}
}

func TestUpdateSpaceWithWebhookRejectsMaximumBelowStoredDefault(t *testing.T) {
	pool := settingsPool(t)
	plane := mediaplane.ProviderChalkSFU.SettingName()
	tenant, space := seedSettingsSpace(t, pool, nil, &plane, plane)
	repository := NewSpaceRepository(sqlc.New(pool), pool)
	before, err := repository.GetSpace(t.Context(), tenant, space)
	if err != nil {
		t.Fatal(err)
	}

	maximum := int32(3600)
	_, err = repository.UpdateSpace(t.Context(), tenant, space, spaces.UpdateSpaceInput{
		MaximumEpisodeDurationSeconds: spaces.OptionalInt32{Set: true, Value: &maximum},
	})
	if !errors.Is(err, spaces.ErrInvalidEpisodeCeiling) {
		t.Fatalf("lowering only the maximum below the stored default = %v, want %v", err, spaces.ErrInvalidEpisodeCeiling)
	}

	after, err := repository.GetSpace(t.Context(), tenant, space)
	if err != nil {
		t.Fatal(err)
	}
	if after.DefaultEpisodeDurationSeconds != before.DefaultEpisodeDurationSeconds ||
		after.MaximumEpisodeDurationSeconds != before.MaximumEpisodeDurationSeconds ||
		!after.UpdatedAt.Equal(before.UpdatedAt) {
		t.Fatalf("the rejected update changed the Space: before=%+v after=%+v", before, after)
	}
}
