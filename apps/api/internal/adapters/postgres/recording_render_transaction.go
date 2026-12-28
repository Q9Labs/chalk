package postgres

import (
	"context"
	"math/rand/v2"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

const (
	renderTransactionTries   = 3
	renderTransactionMaxWait = 25 * time.Millisecond
)

// transaction runs work again from the start when it clashed with another
// transaction, so a clash does not cost the job one of its attempts. Work must
// set every variable it leaves for the caller on each run, and must do nothing
// outside the database.
func (r RecordingRenderRepository) transaction(ctx context.Context, options pgx.TxOptions, work func(pgx.Tx, sqlc.Querier) error) error {
	for try := 1; ; try++ {
		err := r.tryTransaction(ctx, options, work)
		if try == renderTransactionTries || !transactionClash(err) {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(time.Millisecond + rand.N(renderTransactionMaxWait)):
		}
	}
}

func (r RecordingRenderRepository) tryTransaction(ctx context.Context, options pgx.TxOptions, work func(pgx.Tx, sqlc.Querier) error) error {
	tx, err := r.pool.BeginTx(ctx, options)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := work(tx, sqlc.New(tx)); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
