package postgres

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

// pipelineStep runs exactly one statement on db and stores its result. pipeline calls it twice: once to learn the
// statement and its arguments, and once to read the result. So its arguments cannot come from an earlier step, and
// it must return the statement's error (wrapped with %w is fine).
type pipelineStep func(db sqlc.DBTX) error

var errPipelineRecorded = errors.New("statement recorded for a pipeline")

// pipeline sends the statements of several steps in one round trip. Postgres still runs them one after another, in
// order, each with its own snapshot, so locks are taken in step order and a later statement sees what an earlier one
// waited for. The first step that returns an error ends the pipeline, and the caller rolls back.
func pipeline(ctx context.Context, tx pgx.Tx, steps ...pipelineStep) error {
	batch := &pgx.Batch{}
	for index, step := range steps {
		if err := step(pipelineRecorder{batch}); !errors.Is(err, errPipelineRecorded) || batch.Len() != index+1 {
			return fmt.Errorf("pipeline step %d must run one statement and return its error: %w", index+1, err)
		}
	}
	results := tx.SendBatch(ctx, batch)
	for _, step := range steps {
		if err := step(pipelineResults{results}); err != nil {
			_ = results.Close()
			return err
		}
	}
	return results.Close()
}

type pipelineRecorder struct{ batch *pgx.Batch }

func (r pipelineRecorder) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	r.batch.Queue(sql, args...)
	return pgconn.CommandTag{}, errPipelineRecorded
}

func (r pipelineRecorder) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	r.batch.Queue(sql, args...)
	return nil, errPipelineRecorded
}

func (r pipelineRecorder) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	r.batch.Queue(sql, args...)
	return recordedRow{}
}

type recordedRow struct{}

func (recordedRow) Scan(...any) error { return errPipelineRecorded }

type pipelineResults struct{ results pgx.BatchResults }

func (r pipelineResults) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return r.results.Exec()
}

func (r pipelineResults) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return r.results.Query()
}

func (r pipelineResults) QueryRow(context.Context, string, ...any) pgx.Row {
	return r.results.QueryRow()
}
