package postgres

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

var errRecordingLifecycleDeleted = errors.New("recording lifecycle tombstoned")

// lockRecordingLifecycle serializes recording work admission with deletion in
// the workers' pipeline-before-recording lock order. A zero tenant id means the
// caller is an operator path keyed only by the recording's globally unique id.
func lockRecordingLifecycle(ctx context.Context, queries *sqlc.Queries, tenantID, recordingID utilities.ID) (string, error) {
	if err := queries.LockRecordingLifecycleAdmission(ctx, recordingID.String()); err != nil {
		return "", err
	}
	if _, err := queries.LockRecordingLifecyclePipeline(ctx, uuid(recordingID)); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	var status string
	var err error
	if tenantID.IsZero() {
		var recording sqlc.LockRecordingForLifecycleRow
		recording, err = queries.LockRecordingForLifecycle(ctx, uuid(recordingID))
		status = recording.Status
	} else {
		var recording sqlc.LockTenantRecordingForLifecycleRow
		recording, err = queries.LockTenantRecordingForLifecycle(ctx, sqlc.LockTenantRecordingForLifecycleParams{TenantID: uuid(tenantID), ID: uuid(recordingID)})
		status = recording.Status
	}
	if err != nil {
		return "", err
	}
	if status == "deleted" {
		return status, errRecordingLifecycleDeleted
	}
	return status, nil
}

func lockRecordingExportAdmission(ctx context.Context, tx pgx.Tx, tenantID, recordingID utilities.ID) error {
	if _, err := lockRecordingLifecycle(ctx, sqlc.New(tx), tenantID, recordingID); err != nil {
		if errors.Is(err, errRecordingLifecycleDeleted) {
			return recordingpipeline.ErrExportUnavailable
		}
		return fmt.Errorf("lock recording export lifecycle: %w", err)
	}
	return nil
}
