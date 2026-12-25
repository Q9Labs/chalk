package postgres

import (
	"context"
	"fmt"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

type recordingClaimQuerier interface {
	RecordingClaimIsDue(context.Context, sqlc.RecordingClaimIsDueParams) (bool, error)
	ClaimRecordingJob(context.Context, sqlc.ClaimRecordingJobParams) (sqlc.ClaimRecordingJobRow, error)
}

func (r RecordingPipelineRepository) ClaimDue(ctx context.Context, input recordingpipeline.ClaimInput, within time.Duration) (bool, error) {
	due, err := r.queries.RecordingClaimIsDue(ctx, sqlc.RecordingClaimIsDueParams{
		Kind: string(input.Kind), WithinSeconds: within.Seconds(), ClaimRequestID: uuid(input.ClaimRequestID),
	})
	if err != nil {
		return false, fmt.Errorf("check for a due recording job: %w", err)
	}
	return due, nil
}
