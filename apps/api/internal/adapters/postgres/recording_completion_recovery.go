package postgres

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
)

var errCompletionRecoveryReplayed = errors.New("recording completion recovery replayed")

// RequestCompletionRecovery grants one completion-only claim without resetting
// the automatic attempt budget or replacing the failed authority history.
func (r RecordingPipelineRepository) RequestCompletionRecovery(ctx context.Context, input recordingpipeline.CompletionRecoveryInput, objects recordingpipeline.CompletionRecoveryObjects) error {
	ctx, span := otel.Tracer("chalk/recordingpipeline").Start(ctx, "recording.completion.recovery.request")
	defer span.End()
	outcome, reason := "rejected", "error"
	defer func() {
		span.SetAttributes(attribute.String("outcome", outcome), attribute.String("reason", reason))
		slog.InfoContext(ctx, "Recording completion recovery request", "event", "recording.completion.recovery.request", "outcome", outcome, "reason", reason, "request_id", input.RequestID.String(), "recording_id", input.RecordingID.String())
	}()
	if input.TenantID.IsZero() || input.RecordingID.IsZero() || input.RequestID.IsZero() ||
		strings.TrimSpace(input.Operator) == "" || len(input.Operator) > 256 ||
		strings.TrimSpace(input.Reason) == "" || len(input.Reason) > 1024 || objects == nil {
		reason = "invalid_request"
		return recordingpipeline.ErrCompletionRecoveryUnavailable
	}
	err := r.transaction(ctx, func(tx pgx.Tx, _ recordingPipelineQuerier) error {
		queries := sqlc.New(tx)
		candidate, err := completionRecoveryCandidate(ctx, queries, input, objects)
		if err != nil {
			return err
		}
		_, err = queries.RequestRecordingCompletionRecovery(ctx, sqlc.RequestRecordingCompletionRecoveryParams{
			JobID: candidate.ID, RequestID: uuid(input.RequestID), Operator: input.Operator, Reason: input.Reason, SourceExpiresAt: candidate.SourceExpiresAt,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return refuseCompletionRecovery("source_expired", nil)
		}
		return err
	})
	if errors.Is(err, errCompletionRecoveryReplayed) {
		outcome, reason = "replayed", "same_request"
		return nil
	}
	if err != nil {
		var refused recordingpipeline.CompletionRecoveryRefusedError
		if errors.As(err, &refused) {
			reason = refused.Rule
		}
		return fmt.Errorf("request Recording completion recovery: %w", err)
	}
	outcome, reason = "accepted", "queued"
	return nil
}

// CheckCompletionRecovery applies every rule of RequestCompletionRecovery, reads every stored piece's facts and writes nothing.
func (r RecordingPipelineRepository) CheckCompletionRecovery(ctx context.Context, tenantID, recordingID utilities.ID, objects recordingpipeline.CompletionRecoveryObjects) error {
	return r.transaction(ctx, func(tx pgx.Tx, _ recordingPipelineQuerier) error {
		_, err := completionRecoveryCandidate(ctx, sqlc.New(tx), recordingpipeline.CompletionRecoveryInput{TenantID: tenantID, RecordingID: recordingID}, objects)
		return err
	})
}

func completionRecoveryCandidate(ctx context.Context, queries *sqlc.Queries, input recordingpipeline.CompletionRecoveryInput, objects recordingpipeline.CompletionRecoveryObjects) (sqlc.GetRecordingCompletionRecoveryCandidateRow, error) {
	none := sqlc.GetRecordingCompletionRecoveryCandidateRow{}
	tenantID, recordingID := uuid(input.TenantID), uuid(input.RecordingID)
	if _, err := lockRecordingLifecycle(ctx, queries, input.TenantID, input.RecordingID); err != nil {
		if errors.Is(err, errRecordingLifecycleDeleted) {
			return none, refuseCompletionRecovery("recording_deleted", nil)
		}
		return none, notFoundCompletionRecovery(err)
	}
	// A separate locking statement ensures duplicate requests see the committed
	// grant, including requests that were blocked on the first transaction.
	if _, err := queries.LockRecordingCompletionRecovery(ctx, sqlc.LockRecordingCompletionRecoveryParams{TenantID: tenantID, RecordingID: recordingID}); err != nil {
		return none, notFoundCompletionRecovery(err)
	}
	existing, err := queries.GetRecordingCompletionRecovery(ctx, sqlc.GetRecordingCompletionRecoveryParams{TenantID: tenantID, RecordingID: recordingID})
	if err == nil {
		if existing.RequestID == uuid(input.RequestID) && existing.Operator == input.Operator && existing.Reason == input.Reason {
			return none, errCompletionRecoveryReplayed
		}
		return none, refuseCompletionRecovery("already_requested", recordingpipeline.ErrCompletionRecoveryAlreadyRequested)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return none, err
	}
	candidate, err := queries.GetRecordingCompletionRecoveryCandidate(ctx, sqlc.GetRecordingCompletionRecoveryCandidateParams{TenantID: tenantID, RecordingID: recordingID})
	if err != nil {
		return none, notFoundCompletionRecovery(err)
	}
	if candidate.RefusedBy != "" {
		return none, refuseCompletionRecovery(candidate.RefusedBy, nil)
	}
	bundles, err := queries.ListRecordingCompletionRecoveryBundles(ctx, sqlc.ListRecordingCompletionRecoveryBundlesParams{TenantID: tenantID, RecordingID: recordingID})
	if err != nil {
		return none, err
	}
	if len(bundles) == 0 {
		return none, refuseCompletionRecovery("source_missing", nil)
	}
	return candidate, validateCompletionRecoveryBundles(ctx, objects, bundles)
}

func refuseCompletionRecovery(rule string, cause error) error {
	if cause == nil {
		cause = recordingpipeline.ErrCompletionRecoveryUnavailable
	}
	return recordingpipeline.CompletionRecoveryRefusedError{Rule: rule, Cause: cause}
}

func notFoundCompletionRecovery(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return refuseCompletionRecovery("not_found", nil)
	}
	return err
}

func validateCompletionRecoveryBundles(ctx context.Context, objects recordingpipeline.CompletionRecoveryObjects, bundles []sqlc.ListRecordingCompletionRecoveryBundlesRow) error {
	for _, bundle := range bundles {
		facts, err := objects.InspectObject(ctx, bundle.ObjectKey)
		if err != nil {
			return refuseCompletionRecovery("source_inspection_failed", fmt.Errorf("inspect Recording recovery source: %w: %w", recordingpipeline.ErrCompletionRecoveryUnavailable, err))
		}
		checksum, err := objectstorage.ObjectSHA256(facts)
		if err != nil || facts.Size != bundle.ByteSize || !bytes.Equal(checksum, bundle.Checksum) {
			return refuseCompletionRecovery("source_facts_mismatch", nil)
		}
	}
	return nil
}
