package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// savepointTransactor keeps the scheduler's transactions inside one outer
// transaction that the test rolls back, so nothing is committed.
type savepointTransactor struct{ outer pgx.Tx }

func (t savepointTransactor) BeginTx(ctx context.Context, _ pgx.TxOptions) (pgx.Tx, error) {
	return t.outer.Begin(ctx)
}

func (savepointTransactor) Acquire(context.Context) (*pgxpool.Conn, error) {
	return nil, errors.New("a connection from the pool cannot see the outer transaction")
}
