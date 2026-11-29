package postgres

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// lockRecordingLifecycleWork serializes recording work admission with recording
// deletion and refuses work after the recording tombstone. lockErrorContext is
// the wrapping text used by callers that already had one.
func lockRecordingLifecycleWork(ctx context.Context, queries *sqlc.Queries, tenantID, recordingID utilities.ID, unavailable error, lockErrorContext string) error {
	if err := queries.LockRecordingLifecycleAdmission(ctx, recordingID.String()); err != nil {
		if lockErrorContext == "" {
			return err
		}
		return fmt.Errorf("%s: %w", lockErrorContext, err)
	}
	recording, err := queries.LockTenantRecordingForLifecycle(ctx, sqlc.LockTenantRecordingForLifecycleParams{TenantID: uuid(tenantID), ID: uuid(recordingID)})
	if err != nil {
		return err
	}
	if recording.Status == "deleted" {
		return unavailable
	}
	return nil
}

func lockRecordingExportAdmission(ctx context.Context, tx pgx.Tx, tenantID, recordingID utilities.ID) error {
	if err := lockRecordingLifecycleWork(ctx, sqlc.New(tx), tenantID, recordingID, recordingpipeline.ErrExportUnavailable, "lock recording export lifecycle"); err != nil {
		return err
	}
	return lockRecordingPipelineExport(ctx, tx, tenantID, recordingID)
}

// lockRecordingPipelineExport acquires the pipeline lock after the recording
// lock so export admission and recording deletion serialize in one order.
func lockRecordingPipelineExport(ctx context.Context, tx pgx.Tx, tenantID, recordingID utilities.ID) error {
	if _, err := tx.Exec(ctx, `select recording_id from recording_pipelines where tenant_id=$1 and recording_id=$2 for update`, tenantID.Bytes(), recordingID.Bytes()); err != nil {
		return fmt.Errorf("lock recording export request: %w", err)
	}
	return nil
}
