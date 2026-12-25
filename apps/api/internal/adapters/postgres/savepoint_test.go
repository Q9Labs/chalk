package postgres

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5"
)

// savepointTransactor keeps the scheduler's transactions inside one outer
// transaction that the test rolls back, so nothing is committed.
type savepointTransactor struct{ outer pgx.Tx }

func (t savepointTransactor) BeginTx(ctx context.Context, options pgx.TxOptions) (pgx.Tx, error) {
	return BeginSavepoint(ctx, t.outer, options)
}

// BeginSavepoint stands in for a repository's transaction inside an outer one. A savepoint cannot run the
// repository's own begin, so only its settings follow it.
func BeginSavepoint(ctx context.Context, outer pgx.Tx, options pgx.TxOptions) (pgx.Tx, error) {
	savepoint, err := outer.Begin(ctx)
	if err != nil {
		return nil, err
	}
	_, err = savepoint.Exec(ctx, strings.TrimPrefix(options.BeginQuery, "begin;"))
	return savepoint, err
}
