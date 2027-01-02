package observability

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

func (q operationQuerier) ListRecordingJobsWithoutSource(ctx context.Context) ([]sqlc.ListRecordingJobsWithoutSourceRow, error) {
	startedAt := time.Now()
	jobs, err := q.next.ListRecordingJobsWithoutSource(ctx)
	LogOperation(ctx, q.logger, "db.query", "ListRecordingJobsWithoutSource", startedAt, err)
	return jobs, err
}

func (q operationQuerier) ReportRecordingCaptureMisses(ctx context.Context) ([]sqlc.ReportRecordingCaptureMissesRow, error) {
	startedAt := time.Now()
	misses, err := q.next.ReportRecordingCaptureMisses(ctx)
	LogOperation(ctx, q.logger, "db.query", "ReportRecordingCaptureMisses", startedAt, err)
	return misses, err
}

func (q operationQuerier) ListRecordingCapturesToRepair(ctx context.Context) ([]pgtype.UUID, error) {
	startedAt := time.Now()
	recordings, err := q.next.ListRecordingCapturesToRepair(ctx)
	LogOperation(ctx, q.logger, "db.query", "ListRecordingCapturesToRepair", startedAt, err)
	return recordings, err
}

func (q operationQuerier) RepairRecordingCapture(ctx context.Context, recordingID pgtype.UUID) (int32, error) {
	startedAt := time.Now()
	repaired, err := q.next.RepairRecordingCapture(ctx, recordingID)
	LogOperation(ctx, q.logger, "db.query", "RepairRecordingCapture", startedAt, err)
	return repaired, err
}

func (q operationQuerier) NoteRecordingLimit(ctx context.Context, arg sqlc.NoteRecordingLimitParams) error {
	startedAt := time.Now()
	err := q.next.NoteRecordingLimit(ctx, arg)
	LogOperation(ctx, q.logger, "db.query", "NoteRecordingLimit", startedAt, err)
	return err
}
