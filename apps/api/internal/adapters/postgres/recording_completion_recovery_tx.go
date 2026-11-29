package postgres

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

type completionRecoveryResult struct {
	outcome string
	reason  string
}

func validCompletionRecoveryInput(input recordingpipeline.CompletionRecoveryInput, objects recordingpipeline.CompletionRecoveryObjects) bool {
	return !input.TenantID.IsZero() && !input.RecordingID.IsZero() && !input.RequestID.IsZero() &&
		strings.TrimSpace(input.Operator) != "" && len(input.Operator) <= 256 &&
		strings.TrimSpace(input.Reason) != "" && len(input.Reason) <= 1024 && objects != nil
}

func requestCompletionRecoveryTx(ctx context.Context, tx pgx.Tx, input recordingpipeline.CompletionRecoveryInput, objects recordingpipeline.CompletionRecoveryObjects) (completionRecoveryResult, error) {
	result := completionRecoveryResult{outcome: "rejected", reason: "not_eligible"}
	queries := sqlc.New(tx)
	if err := lockRecordingLifecycleWork(ctx, queries, input.TenantID, input.RecordingID, recordingpipeline.ErrCompletionRecoveryUnavailable, ""); err != nil {
		return result, err
	}
	// A separate locking statement ensures duplicate requests see the committed
	// grant, including requests that were blocked on the first transaction.
	if _, err := queries.LockRecordingCompletionRecovery(ctx, sqlc.LockRecordingCompletionRecoveryParams{TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID)}); err != nil {
		return result, err
	}
	replayed, err := completionRecoveryReplay(ctx, queries, input)
	if err != nil {
		if errors.Is(err, recordingpipeline.ErrCompletionRecoveryAlreadyRequested) {
			result.reason = "already_requested"
		}
		return result, err
	}
	if replayed {
		return completionRecoveryResult{outcome: "replayed", reason: "same_request"}, nil
	}
	candidate, err := queries.GetRecordingCompletionRecoveryCandidate(ctx, sqlc.GetRecordingCompletionRecoveryCandidateParams{TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID)})
	if err != nil {
		return result, err
	}
	bundles, err := queries.ListRecordingCompletionRecoveryBundles(ctx, sqlc.ListRecordingCompletionRecoveryBundlesParams{TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID)})
	if err != nil {
		return result, err
	}
	failureReason, err := validateCompletionRecoverySources(ctx, objects, bundles)
	if err != nil {
		result.reason = failureReason
		return result, err
	}
	_, err = queries.RequestRecordingCompletionRecovery(ctx, sqlc.RequestRecordingCompletionRecoveryParams{
		JobID: candidate.ID, RequestID: uuid(input.RequestID), Operator: input.Operator, Reason: input.Reason, SourceExpiresAt: candidate.SourceExpiresAt,
	})
	return result, err
}

func completionRecoveryReplay(ctx context.Context, queries *sqlc.Queries, input recordingpipeline.CompletionRecoveryInput) (bool, error) {
	existing, err := queries.GetRecordingCompletionRecovery(ctx, sqlc.GetRecordingCompletionRecoveryParams{TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID)})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if existing.RequestID == uuid(input.RequestID) && existing.Operator == input.Operator && existing.Reason == input.Reason {
		return true, nil
	}
	return false, recordingpipeline.ErrCompletionRecoveryAlreadyRequested
}

func validateCompletionRecoverySources(ctx context.Context, objects recordingpipeline.CompletionRecoveryObjects, bundles []sqlc.ListRecordingCompletionRecoveryBundlesRow) (string, error) {
	if len(bundles) == 0 {
		return "source_missing", recordingpipeline.ErrCompletionRecoveryUnavailable
	}
	for _, bundle := range bundles {
		facts, err := objects.InspectObject(ctx, bundle.ObjectKey)
		if err != nil {
			return "source_inspection_failed", fmt.Errorf("inspect Recording recovery source: %w: %w", recordingpipeline.ErrCompletionRecoveryUnavailable, err)
		}
		checksum, err := objectstorage.ObjectSHA256(facts)
		if err != nil || facts.Size != bundle.ByteSize || !bytes.Equal(checksum, bundle.Checksum) {
			return "source_facts_mismatch", recordingpipeline.ErrCompletionRecoveryUnavailable
		}
	}
	return "", nil
}
