package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/webhooks"
)

func lockSpaceForUpdate(ctx context.Context, tx pgx.Tx, queries *sqlc.Queries, tenantID, spaceID utilities.ID) (spaces.Space, error) {
	if _, err := tx.Exec(ctx, `select id from spaces where tenant_id=$1 and id=$2 for update`, uuid(tenantID), uuid(spaceID)); err != nil {
		return spaces.Space{}, err
	}
	row, err := queries.GetTenantSpace(ctx, sqlc.GetTenantSpaceParams{TenantID: uuid(tenantID), ID: uuid(spaceID)})
	if errors.Is(err, pgx.ErrNoRows) {
		return spaces.Space{}, spaces.ErrSpaceNotFound
	}
	if err != nil {
		return spaces.Space{}, err
	}
	return mapSpace(row), nil
}

// The default-not-above-maximum rule holds for the Space after the update, so a
// patch that changes only one duration is checked against the stored other one.
func validateMergedEpisodeDurations(before spaces.Space, input spaces.UpdateSpaceInput) error {
	return spaces.ValidateEpisodeDurations(
		mergedInt32(input.DefaultEpisodeDurationSeconds, before.DefaultEpisodeDurationSeconds),
		mergedInt32(input.MaximumEpisodeDurationSeconds, before.MaximumEpisodeDurationSeconds),
	)
}

func mergedInt32(input spaces.OptionalInt32, stored int32) int32 {
	if input.Set && input.Value != nil {
		return *input.Value
	}
	return stored
}

func (r SpaceRepository) updateSpaceWithWebhook(ctx context.Context, tenantID, spaceID utilities.ID, input spaces.UpdateSpaceInput) (spaces.Space, error) {
	tx, err := beginPlaneWrite(ctx, r.pool)
	if err != nil {
		return spaces.Space{}, err
	}
	defer tx.Rollback(ctx)
	queries := sqlc.New(tx)
	before, err := lockSpaceForUpdate(ctx, tx, queries, tenantID, spaceID)
	if err != nil {
		return spaces.Space{}, err
	}
	if err := validateMergedEpisodeDurations(before, input); err != nil {
		return spaces.Space{}, err
	}
	changed := spaceChangedFields(before, input)
	if len(changed) == 0 && !spaceSettingsChanged(before, input) {
		if err := tx.Commit(ctx); err != nil {
			return spaces.Space{}, err
		}
		return r.withSpaceRoles(ctx, before)
	}
	row, err := queries.UpdateTenantSpace(ctx, updateTenantSpaceParams(tenantID, spaceID, input))
	if uniqueConstraintViolation(err, "spaces_tenant_id_slug_key") {
		return spaces.Space{}, spaces.ErrSpaceSlugAlreadyUsed
	}
	if err != nil {
		return spaces.Space{}, err
	}
	after := mapSpace(row)
	emittedChanged := emittableSpaceChangedFields(changed)
	if len(emittedChanged) == 0 {
		// Only values the installed webhook SDKs cannot yet carry changed. The
		// update still commits; it just has no contract-safe space.updated Event.
		if err := tx.Commit(ctx); err != nil {
			return spaces.Space{}, err
		}
		return r.withSpaceRoles(ctx, after)
	}
	metric, err := fanoutWebhookEvent(ctx, tx, webhookProduction{
		TenantID:     tenantID,
		EventName:    webhooks.EventSpaceUpdated,
		SemanticKey:  "space:" + spaceID.String() + ":space.updated:" + after.UpdatedAt.UTC().Format(time.RFC3339Nano),
		ResourceType: "space",
		ResourceID:   spaceID,
		OccurredAt:   after.UpdatedAt,
		Body: func(metadata webhooks.EventMetadata) ([]byte, [32]byte, error) {
			return webhooks.EncodeSpaceEvent(metadata, spaceWebhookSnapshot(after), emittedChanged)
		},
	})
	if err != nil {
		return spaces.Space{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return spaces.Space{}, err
	}
	metric.Record(ctx)
	return r.withSpaceRoles(ctx, after)
}
