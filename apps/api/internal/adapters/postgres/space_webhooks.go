package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/webhooks"
)

func (r SpaceRepository) createSpaceWithWebhook(ctx context.Context, input spaces.CreateSpaceInput) (spaces.Space, error) {
	tx, err := beginPlaneWrite(ctx, r.pool)
	if err != nil {
		return spaces.Space{}, err
	}
	defer tx.Rollback(ctx)
	// CreateSpace locks the Tenant row; take the later journey write intent first,
	// matching delivery and purge even when a purge fence is already queued.
	if _, err := tx.Exec(ctx, `lock table observability_journey_events in row exclusive mode`); err != nil {
		return spaces.Space{}, err
	}
	queries := sqlc.New(tx)
	if input.RequestKey != "" {
		_, err := queries.ReserveSpaceCreateRequest(ctx, sqlc.ReserveSpaceCreateRequestParams{
			TenantID:           uuid(input.TenantID),
			RequestKey:         input.RequestKey,
			RequestFingerprint: input.RequestFingerprint[:],
			SpaceID:            uuid(input.ID),
		})
		if errors.Is(err, pgx.ErrNoRows) {
			existing, getErr := queries.GetSpaceCreateRequest(ctx, sqlc.GetSpaceCreateRequestParams{
				TenantID: uuid(input.TenantID), RequestKey: input.RequestKey,
			})
			if getErr != nil {
				return spaces.Space{}, fmt.Errorf("get space create replay: %w", getErr)
			}
			if !input.MatchesRequestFingerprint(existing.RequestFingerprint) {
				return spaces.Space{}, spaces.ErrIdempotencyConflict
			}
			if !existing.SpaceID.Valid {
				return spaces.Space{}, errors.New("space create replay has no resource")
			}
			row, getErr := queries.GetTenantSpace(ctx, sqlc.GetTenantSpaceParams{
				TenantID: uuid(input.TenantID), ID: existing.SpaceID,
			})
			if errors.Is(getErr, pgx.ErrNoRows) {
				return spaces.Space{}, spaces.ErrSpaceNotFound
			}
			if getErr != nil {
				return spaces.Space{}, fmt.Errorf("get space create replay resource: %w", getErr)
			}
			space := mapSpace(row)
			if err := tx.Commit(ctx); err != nil {
				return spaces.Space{}, fmt.Errorf("commit space create replay: %w", err)
			}
			return r.withSpaceRoles(ctx, space)
		}
		if err != nil {
			return spaces.Space{}, fmt.Errorf("reserve space create request: %w", err)
		}
	}
	row, err := queries.CreateSpace(ctx, createSpaceParams(input))
	if err != nil {
		if uniqueConstraintViolation(err, "spaces_tenant_id_slug_key") {
			return spaces.Space{}, spaces.ErrSpaceSlugAlreadyUsed
		}
		return spaces.Space{}, err
	}
	space := mapCreatedSpace(row)
	metric, err := fanoutWebhookEvent(ctx, tx, webhookProduction{
		TenantID:     input.TenantID,
		EventName:    webhooks.EventSpaceCreated,
		SemanticKey:  "space:" + space.ID.String() + ":created",
		ResourceType: "space",
		ResourceID:   space.ID,
		OccurredAt:   space.CreatedAt,
		Body: func(metadata webhooks.EventMetadata) ([]byte, [32]byte, error) {
			return webhooks.EncodeSpaceEvent(metadata, spaceWebhookSnapshot(space), nil)
		},
	})
	if err != nil {
		return spaces.Space{}, fmt.Errorf("produce space.created webhook: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return spaces.Space{}, err
	}
	metric.Record(ctx)
	return r.withSpaceRoles(ctx, space)
}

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

func (r SpaceRepository) archiveSpaceWithWebhook(ctx context.Context, tenantID, spaceID utilities.ID) (spaces.Space, error) {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return spaces.Space{}, err
	}
	defer tx.Rollback(ctx)
	queries := sqlc.New(tx)
	beforeRow, err := queries.LockTenantSpaceForUpdate(ctx, sqlc.LockTenantSpaceForUpdateParams{TenantID: uuid(tenantID), ID: uuid(spaceID)})
	if errors.Is(err, pgx.ErrNoRows) {
		return spaces.Space{}, spaces.ErrSpaceNotFound
	}
	if err != nil {
		return spaces.Space{}, err
	}
	before := mapSpace(beforeRow)
	if before.ArchivedAt != nil {
		if err := tx.Commit(ctx); err != nil {
			return spaces.Space{}, err
		}
		return r.withSpaceRoles(ctx, before)
	}
	row, err := queries.ArchiveTenantSpace(ctx, sqlc.ArchiveTenantSpaceParams{TenantID: uuid(tenantID), ID: uuid(spaceID)})
	if errors.Is(err, pgx.ErrNoRows) {
		return spaces.Space{}, spaces.ErrSpaceNotFound
	}
	if err != nil {
		return spaces.Space{}, err
	}
	after := mapSpace(row)
	if err := persistSpaceLifecycleJourney(ctx, tx, webhooks.EventSpaceArchived, after.UpdatedAt); err != nil {
		return spaces.Space{}, fmt.Errorf("persist space.archived journey: %w", err)
	}
	metric, err := fanoutWebhookEvent(ctx, tx, webhookProduction{
		TenantID: tenantID, EventName: webhooks.EventSpaceArchived, SemanticKey: "space:" + spaceID.String() + ":archived:" + after.UpdatedAt.UTC().Format(time.RFC3339Nano),
		ResourceType: "space", ResourceID: spaceID, OccurredAt: after.UpdatedAt,
		Body: func(metadata webhooks.EventMetadata) ([]byte, [32]byte, error) {
			return webhooks.EncodeSpaceEvent(metadata, spaceWebhookSnapshot(after), nil)
		},
	})
	if err != nil {
		return spaces.Space{}, fmt.Errorf("produce space.archived webhook: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return spaces.Space{}, err
	}
	metric.Record(ctx)
	return r.withSpaceRoles(ctx, after)
}

func (r SpaceRepository) restoreSpaceWithWebhook(ctx context.Context, tenantID, spaceID utilities.ID) (spaces.Space, error) {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return spaces.Space{}, err
	}
	defer tx.Rollback(ctx)
	queries := sqlc.New(tx)
	beforeRow, err := queries.LockTenantSpaceForUpdate(ctx, sqlc.LockTenantSpaceForUpdateParams{TenantID: uuid(tenantID), ID: uuid(spaceID)})
	if errors.Is(err, pgx.ErrNoRows) {
		return spaces.Space{}, spaces.ErrSpaceNotFound
	}
	if err != nil {
		return spaces.Space{}, err
	}
	before := mapSpace(beforeRow)
	if before.ArchivedAt == nil {
		if err := tx.Commit(ctx); err != nil {
			return spaces.Space{}, err
		}
		return r.withSpaceRoles(ctx, before)
	}
	row, err := queries.RestoreTenantSpace(ctx, sqlc.RestoreTenantSpaceParams{TenantID: uuid(tenantID), ID: uuid(spaceID)})
	if errors.Is(err, pgx.ErrNoRows) {
		return spaces.Space{}, spaces.ErrSpaceNotFound
	}
	if err != nil {
		return spaces.Space{}, err
	}
	after := mapSpace(row)
	if err := persistSpaceLifecycleJourney(ctx, tx, webhooks.EventSpaceRestored, after.UpdatedAt); err != nil {
		return spaces.Space{}, fmt.Errorf("persist space.restored journey: %w", err)
	}
	metric, err := fanoutWebhookEvent(ctx, tx, webhookProduction{
		TenantID: tenantID, EventName: webhooks.EventSpaceRestored, SemanticKey: "space:" + spaceID.String() + ":restored:" + after.UpdatedAt.UTC().Format(time.RFC3339Nano),
		ResourceType: "space", ResourceID: spaceID, OccurredAt: after.UpdatedAt,
		Body: func(metadata webhooks.EventMetadata) ([]byte, [32]byte, error) {
			return webhooks.EncodeSpaceEvent(metadata, spaceWebhookSnapshot(after), nil)
		},
	})
	if err != nil {
		return spaces.Space{}, fmt.Errorf("produce space.restored webhook: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return spaces.Space{}, err
	}
	metric.Record(ctx)
	return r.withSpaceRoles(ctx, after)
}

func samePlaneSetting(a, b *mediaplane.Provider) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

var spaceWebhookChangedFields = map[string]struct{}{
	"admission_policy": {}, "default_episode_duration_seconds": {}, "linger_window_seconds": {},
	"maximum_episode_duration_seconds": {}, "media_plane": {}, "metadata": {}, "name": {},
	"recurring_policy": {}, "slug": {}, "transcript_language": {},
}

func emittableSpaceChangedFields(changed []string) []string {
	result := make([]string, 0, len(changed))
	for _, field := range changed {
		if _, ok := spaceWebhookChangedFields[field]; ok {
			result = append(result, field)
			continue
		}
		// TRIPWIRE(owner=api, by=2027-03-04): recording_policy and transcription_policy can be
		// emitted once SDKs that tolerate unknown changed_fields have been installed long enough.
	}
	return result
}

type spaceFieldComparison struct {
	name    string
	changed bool
}

func spaceChangedFields(before spaces.Space, input spaces.UpdateSpaceInput) []string {
	comparisons := []spaceFieldComparison{
		{"name", optionalStringChanged(input.Name, before.Name)},
		{"slug", optionalStringChanged(input.Slug, before.Slug)},
		{"media_plane", optionalStringChanged(input.MediaPlane, before.MediaPlane)},
		{"metadata", optionalJSONChanged(input.Metadata, before.Metadata)},
		{"recurring_policy", optionalJSONChanged(input.RecurringPolicy, before.RecurringPolicy)},
		{"admission_policy", optionalJSONChanged(input.AdmissionPolicy, before.AdmissionPolicy)},
		{"default_episode_duration_seconds", optionalComparableChanged(input.DefaultEpisodeDurationSeconds.Set, input.DefaultEpisodeDurationSeconds.Value, before.DefaultEpisodeDurationSeconds)},
		{"maximum_episode_duration_seconds", optionalComparableChanged(input.MaximumEpisodeDurationSeconds.Set, input.MaximumEpisodeDurationSeconds.Value, before.MaximumEpisodeDurationSeconds)},
		{"linger_window_seconds", optionalComparableChanged(input.LingerWindowSeconds.Set, input.LingerWindowSeconds.Value, before.LingerWindowSeconds)},
		{"recording_policy", optionalComparableChanged(input.RecordingPolicy.Set, input.RecordingPolicy.Value, before.RecordingPolicy)},
		{"transcription_policy", optionalComparableChanged(input.TranscriptionPolicy.Set, input.TranscriptionPolicy.Value, before.TranscriptionPolicy)},
		{"transcript_language", optionalDeepEqualChanged(input.TranscriptLanguage.Set, input.TranscriptLanguage.Value, before.TranscriptLanguage)},
	}
	result := []string{}
	for _, comparison := range comparisons {
		if comparison.changed {
			result = append(result, comparison.name)
		}
	}
	slices.Sort(result)
	return result
}

func optionalStringChanged(input utilities.OptionalString, before string) bool {
	return optionalComparableChanged(input.Set, input.Value, before)
}

func optionalComparableChanged[T comparable](set bool, value *T, before T) bool {
	return set && value != nil && *value != before
}

func optionalJSONChanged(input utilities.OptionalJSON, before json.RawMessage) bool {
	return input.Set && !semanticJSONEqual(input.Value, before)
}

func optionalDeepEqualChanged[T any](set bool, value T, before T) bool {
	return set && !reflect.DeepEqual(value, before)
}

func semanticJSONEqual(left, right []byte) bool {
	if len(left) == 0 && len(right) == 0 {
		return true
	}
	var leftValue, rightValue any
	if json.Unmarshal(left, &leftValue) != nil || json.Unmarshal(right, &rightValue) != nil {
		return false
	}
	return reflect.DeepEqual(leftValue, rightValue)
}

func spaceWebhookSnapshot(value spaces.Space) webhooks.SpaceSnapshot {
	return webhooks.SpaceSnapshot{ID: value.ID.String(), Name: value.Name, Slug: value.Slug, MediaPlane: value.MediaPlane, ArchivedAt: value.ArchivedAt, CreatedAt: value.CreatedAt, UpdatedAt: value.UpdatedAt}
}

// persistSpaceLifecycleJourney records the committed Space transition inside
// the same transaction as the archive/restore write and webhook outbox event.
// Its attributes intentionally contain only the bounded transition label;
// names, slugs, policies, request bodies, and other tenant payloads never
// enter the journey ledger.
func persistSpaceLifecycleJourney(ctx context.Context, tx pgx.Tx, name webhooks.EventName, occurredAt time.Time) error {
	if name != webhooks.EventSpaceArchived && name != webhooks.EventSpaceRestored {
		return fmt.Errorf("unsupported Space lifecycle journey transition %q", name)
	}
	journey, err := lifecycleJourneyFromContext(ctx)
	if err != nil {
		return err
	}
	if err := persistLifecycleJourneyRoot(ctx, tx, journey, string(name)+"_requested"); err != nil {
		return err
	}
	eventID, err := utilities.NewID()
	if err != nil {
		return err
	}
	attributes, err := json.Marshal(map[string]string{"transition": string(name)})
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `insert into observability_journey_events(event_id,journey_id,sequence,occurred_at,name,phase,state,origin_kind,first_observed_layer,upstream_visibility,parent_event_id,trace_id,span_id,attributes) values($1,$2,1,$3,$4,'terminal','succeeded','server','api','complete',$5,$6,$7,$8) on conflict(event_id) do nothing`, uuid(eventID), uuid(journey.JourneyID), occurredAt, name, uuid(journey.ParentEventID), optionalText(journey.TraceID), optionalText(journey.SpanID), attributes)
	return err
}
