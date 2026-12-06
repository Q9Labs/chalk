package postgres

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// settleRecordingDeletionIfClean is the single recording.deleted producer. The
// tombstone update and the webhook insert commit in the cleanup completion
// transaction (or in the tombstone transaction when there was nothing to clean).
func settleRecordingDeletionIfClean(ctx context.Context, tx pgx.Tx, tenantID, recordingID utilities.ID) (webhookCommitMetric, error) {
	q := sqlc.New(tx)
	if err := q.LockRecordingLifecycleAdmission(ctx, recordingID.String()); err != nil {
		return webhookCommitMetric{}, fmt.Errorf("lock recording delete settlement: %w", err)
	}
	row, err := q.SettleRecordingDeletionIfClean(ctx, sqlc.SettleRecordingDeletionIfCleanParams{TenantID: uuid(tenantID), RecordingID: uuid(recordingID)})
	if errors.Is(err, pgx.ErrNoRows) {
		return webhookCommitMetric{}, nil
	}
	if err != nil {
		return webhookCommitMetric{}, fmt.Errorf("settle recording deletion: %w", err)
	}
	metric, err := produceRecordingWebhook(ctx, tx, tenantID, recordingID, "deleted", row.Time.UTC(), "")
	if err != nil {
		return webhookCommitMetric{}, fmt.Errorf("produce recording deleted webhook: %w", err)
	}
	return metric, nil
}
