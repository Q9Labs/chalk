package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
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

// spaceChangedFieldTable is the one list of Space fields space.updated can name. The
// contract's changed_fields enum must match it (see the drift test).
var spaceChangedFieldTable = []spaceChangedField{
	{"admission_policy", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalJSONChanged(i.AdmissionPolicy, b.AdmissionPolicy)
	}, false},
	{"default_episode_duration_seconds", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalInt32Changed(i.DefaultEpisodeDurationSeconds, b.DefaultEpisodeDurationSeconds)
	}, false},
	{"linger_window_seconds", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalInt32Changed(i.LingerWindowSeconds, b.LingerWindowSeconds)
	}, false},
	{"maximum_episode_duration_seconds", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalInt32Changed(i.MaximumEpisodeDurationSeconds, b.MaximumEpisodeDurationSeconds)
	}, false},
	{"media_plane", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalStringChanged(i.MediaPlane, b.MediaPlane)
	}, false},
	{"metadata", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalJSONChanged(i.Metadata, b.Metadata)
	}, false},
	{"name", func(b spaces.Space, i spaces.UpdateSpaceInput) bool { return optionalStringChanged(i.Name, b.Name) }, false},
	// TRIPWIRE(owner=api, by=2027-03-04): emit recording_policy and transcription_policy once
	// integrators run an SDK with the open-enum verifier; SDK 6.3.2 rejects names it does not list.
	{"recording_policy", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalComparableChanged(i.RecordingPolicy.Set, i.RecordingPolicy.Value, b.RecordingPolicy)
	}, true},
	{"recurring_policy", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalJSONChanged(i.RecurringPolicy, b.RecurringPolicy)
	}, false},
	{"slug", func(b spaces.Space, i spaces.UpdateSpaceInput) bool { return optionalStringChanged(i.Slug, b.Slug) }, false},
	{"transcript_language", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalDeepEqualChanged(i.TranscriptLanguage.Set, i.TranscriptLanguage.Value, b.TranscriptLanguage)
	}, false},
	{"transcription_policy", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalComparableChanged(i.TranscriptionPolicy.Set, i.TranscriptionPolicy.Value, b.TranscriptionPolicy)
	}, true},
}

type spaceChangedField struct {
	name    string
	changed func(before spaces.Space, input spaces.UpdateSpaceInput) bool
	// held fields are detected but left out of space.updated until installed SDKs accept them.
	held bool
}

// spaceChangedFields returns every changed field and the subset space.updated may carry, both sorted.
func spaceChangedFields(before spaces.Space, input spaces.UpdateSpaceInput) (changed, emitted []string) {
	changed, emitted = []string{}, []string{}
	for _, field := range spaceChangedFieldTable {
		if !field.changed(before, input) {
			continue
		}
		changed = append(changed, field.name)
		if !field.held {
			emitted = append(emitted, field.name)
		}
	}
	return changed, emitted
}

func optionalInt32Changed(input spaces.OptionalInt32, before int32) bool {
	return optionalComparableChanged(input.Set, input.Value, before)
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
