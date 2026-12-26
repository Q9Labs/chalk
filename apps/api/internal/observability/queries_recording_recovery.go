package observability

import (
	"context"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

func (q operationQuerier) ListRecordingJobsWithoutSource(ctx context.Context) ([]sqlc.ListRecordingJobsWithoutSourceRow, error) {
	startedAt := time.Now()
	jobs, err := q.next.ListRecordingJobsWithoutSource(ctx)
	LogOperation(ctx, q.logger, "db.query", "ListRecordingJobsWithoutSource", startedAt, err)
	return jobs, err
}
