package postgres

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func (r RecordingRepository) completeQueuedObject(ctx context.Context, lease sqlc.CompleteTranscriptionCleanupJobParams) ([]webhookCommitMetric, error) {
	tx, err := r.transactor.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("begin recording delete cleanup completion: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	row, err := sqlc.New(tx).CompleteTranscriptionCleanupJob(ctx, lease)
	if err != nil {
		return nil, err
	}
	metrics, err := publishRecordingDeleteWebhooksIfClean(ctx, tx, utilities.IDFromBytes(row.TenantID.Bytes), utilities.IDFromBytes(row.RecordingID.Bytes))
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("commit recording delete cleanup completion: %w", err)
	}
	return metrics, nil
}

func (r RecordingRepository) publishRecordingDeleteWebhooks(ctx context.Context, input recordings.DeleteInput) error {
	tx, err := r.transactor.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin recording delete webhook publication: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	metrics, err := publishRecordingDeleteWebhooksIfClean(ctx, tx, input.TenantID, input.RecordingID)
	if err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit recording delete webhook publication: %w", err)
	}
	for _, metric := range metrics {
		metric.Record(ctx)
	}
	return nil
}

func publishRecordingDeleteWebhooksIfClean(ctx context.Context, tx pgx.Tx, tenantID, recordingID utilities.ID) ([]webhookCommitMetric, error) {
	q := sqlc.New(tx)
	if err := q.LockRecordingLifecycleAdmission(ctx, recordingID.String()); err != nil {
		return nil, fmt.Errorf("lock recording delete webhook publication: %w", err)
	}
	unfinished, err := q.CountUnfinishedRecordingDeleteCleanupJobs(ctx, sqlc.CountUnfinishedRecordingDeleteCleanupJobsParams{TenantID: uuid(tenantID), RecordingID: uuid(recordingID)})
	if err != nil {
		return nil, fmt.Errorf("count unfinished recording delete cleanup: %w", err)
	}
	if unfinished > 0 {
		return nil, nil
	}
	occurredAt := time.Now().UTC()
	transcriptRows, err := q.ListDeletedRecordingTranscriptions(ctx, sqlc.ListDeletedRecordingTranscriptionsParams{TenantID: uuid(tenantID), RecordingID: uuid(recordingID)})
	if err != nil {
		return nil, fmt.Errorf("list deleted recording transcripts: %w", err)
	}
	metrics := make([]webhookCommitMetric, 0, len(transcriptRows)+1)
	for _, transcriptRow := range transcriptRows {
		metric, err := produceTranscriptDeletedWebhook(ctx, tx, transcriptRow, occurredAt)
		if err != nil {
			return nil, fmt.Errorf("produce transcript deleted webhook: %w", err)
		}
		metrics = append(metrics, metric)
	}
	metric, err := produceRecordingDeletedWebhook(ctx, tx, tenantID, recordingID, occurredAt)
	if err != nil {
		return nil, fmt.Errorf("produce recording deleted webhook: %w", err)
	}
	metrics = append(metrics, metric)
	return metrics, nil
}
