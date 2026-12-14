package postgres

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// WithCaptureWorkers registers a capture worker beside every window node, under the worker identity environment
// the controller issues their certificates in.
func (s SFUWindowStore) WithCaptureWorkers(environment string) SFUWindowStore {
	s.capture = environment
	return s
}

func (s SFUWindowStore) registerCaptureWorker(ctx context.Context, queries *sqlc.Queries, id string) error {
	if s.capture == "" {
		return nil
	}
	return queries.EnsureRecordingColocatedCaptureWorker(ctx, sqlc.EnsureRecordingColocatedCaptureWorkerParams{
		Environment: s.capture, SfuNode: id, WorkerID: uuid(workeridentity.ColocatedWorkerID(s.capture, id)),
	})
}

// revokeCaptureWorker revokes the node's worker whether or not this controller still issues identities, so a node
// deleted after the capture settings were removed leaves no worker that can claim.
func (s SFUWindowStore) revokeCaptureWorker(ctx context.Context, queries *sqlc.Queries, id string) error {
	return queries.RevokeSFUWindowCaptureWorker(ctx, id)
}

// ForgetIntent drops a reservation whose create the provider refused, and revokes the worker registered with it.
func (s SFUWindowStore) ForgetIntent(ctx context.Context, id string) error {
	return s.inTx(ctx, func(queries *sqlc.Queries) error {
		count, err := queries.ForgetSFUWindowIntent(ctx, id)
		if err := checkSFUWindowWrite(count, err); err != nil {
			return err
		}
		return s.revokeCaptureWorker(ctx, queries, id)
	})
}

func (s SFUWindowStore) inTx(ctx context.Context, write func(*sqlc.Queries) error) error {
	return pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) error { return write(s.queries.WithTx(tx)) })
}
