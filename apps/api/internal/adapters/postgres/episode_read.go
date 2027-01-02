package postgres

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
)

const episodeReadTimeout = 2 * time.Second

// read runs one query without the lifecycle transaction, whose begin, settings and commit cost four more trips.
// The deadline starts once the pool has lent a connection. Only the caller limits the wait for one.
func (r EpisodeLifecycleRepository) read(ctx context.Context, work func(context.Context, *sqlc.Queries) error) error {
	conn, err := r.transactor.Acquire(ctx)
	if err != nil {
		return fmt.Errorf("acquire episode read connection: %w", err)
	}
	defer conn.Release()
	ctx, cancel := context.WithTimeout(ctx, episodeReadTimeout)
	defer cancel()
	err = work(ctx, sqlc.New(lockLimitedReader{conn}))
	if lockWaitTimeout(err) {
		return fmt.Errorf("%w: %w", episodes.ErrLockWait, err)
	}
	return err
}

// lockLimitedReader sends a lock timeout ahead of each query in the same trip. Postgres runs the two as one
// transaction, so the timeout ends with the query. A read that meets a migration's lock then fails after 750 ms and
// keeps its connection. The context deadline alone would hold the connection for 2 s and then close it.
type lockLimitedReader struct{ *pgxpool.Conn }

func (r lockLimitedReader) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	conn := r.Conn.Conn()
	var params pgx.ExtendedQueryBuilder
	if err := params.Build(conn.TypeMap(), nil, args); err != nil {
		return nil, err
	}
	// The query is not a prepared statement. pgx would prepare it in a trip of its own, before the timeout applies,
	// and again after every failure.
	batch := &pgconn.Batch{}
	batch.ExecParams(`select set_config('lock_timeout', '750ms', true)`, nil, nil, nil, nil)
	batch.ExecParams(sql, params.ParamValues, nil, params.ParamFormats, []int16{pgx.BinaryFormatCode})
	results := conn.PgConn().ExecBatch(ctx, batch)
	if results.NextResult() {
		_, _ = results.ResultReader().Close()
	}
	if !results.NextResult() {
		return nil, results.Close()
	}
	return batchRows{Rows: pgx.RowsFromResultReader(conn.TypeMap(), results.ResultReader()), results: results}, nil
}

func (r lockLimitedReader) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	rows, err := r.Query(ctx, sql, args...)
	return singleRow{rows: rows, err: err}
}

// batchRows also reads the end of the batch on Close, which makes the connection ready for its next user.
type batchRows struct {
	pgx.Rows
	results *pgconn.MultiResultReader
}

func (r batchRows) Close() {
	r.Rows.Close()
	_ = r.results.Close()
}

type singleRow struct {
	rows pgx.Rows
	err  error
}

func (r singleRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	defer r.rows.Close()
	if !r.rows.Next() {
		if err := r.rows.Err(); err != nil {
			return err
		}
		return pgx.ErrNoRows
	}
	return r.rows.Scan(dest...)
}
