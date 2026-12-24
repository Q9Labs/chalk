package postgres

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

type captureProcessQuerier interface {
	LockRecordingFleetWorkerClaim(context.Context, sqlc.LockRecordingFleetWorkerClaimParams) (bool, error)
	LockRecordingCaptureProcess(context.Context, pgtype.UUID) (sqlc.LockRecordingCaptureProcessRow, error)
	RegisterRecordingCaptureProcess(context.Context, sqlc.RegisterRecordingCaptureProcessParams) error
	EndRecordingCaptureLeases(context.Context, pgtype.UUID) ([]pgtype.UUID, error)
}

// RegisterCaptureProcess stores the process and ends the capture leases of the one before it in one transaction. It holds
// the worker's row, which a claim holds too, so a late claim of the dead process either commits first and ends here, or
// comes after and is refused.
func (r RecordingPipelineRepository) RegisterCaptureProcess(ctx context.Context, input recordingpipeline.CaptureProcessInput) (recordingpipeline.CaptureProcess, error) {
	workerID, processID := uuid(input.WorkerID), uuid(input.ProcessID)
	var process recordingpipeline.CaptureProcess
	err := r.transaction(ctx, func(_ pgx.Tx, queries recordingPipelineQuerier) error {
		current, err := queries.LockRecordingCaptureProcess(ctx, workerID)
		if err != nil {
			return err
		}
		process = recordingpipeline.CaptureProcess{Number: current.ProcessNumber, Registered: current.ProcessID == processID}
		// The same process asks again when it lost the answer. It may hold captures by now, so nothing ends.
		if process.Registered || current.ProcessNumber != input.Number {
			return nil
		}
		if err := queries.RegisterRecordingCaptureProcess(ctx, sqlc.RegisterRecordingCaptureProcessParams{WorkerID: workerID, ProcessID: processID}); err != nil {
			return err
		}
		ended, err := queries.EndRecordingCaptureLeases(ctx, workerID)
		process = recordingpipeline.CaptureProcess{Number: current.ProcessNumber + 1, Registered: true, EndedCaptures: len(ended)}
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return recordingpipeline.CaptureProcess{}, recordingpipeline.ErrNoCaptureProcess
	}
	if err != nil {
		return recordingpipeline.CaptureProcess{}, fmt.Errorf("register recorder process: %w", err)
	}
	return process, nil
}
