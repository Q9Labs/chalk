package postgres

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/jobqueue"
	"github.com/q9labs/chalk/apps/api/internal/presenting"
)

// FailRenderJob queues another attempt after trouble in the renderer itself. Any other failure, or the last
// attempt, fails the job and its document.
func (r PresentingRepository) FailRenderJob(ctx context.Context, lease presenting.RenderLease, failure presenting.RenderFailure, now time.Time) error {
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin presenting render failure: %w", err)
	}
	defer tx.Rollback(ctx)
	q := r.queries.WithTx(tx)
	if err := lockPresentingRenderDocument(ctx, q, lease); err != nil {
		return err
	}
	decision := presenting.RenderBackoff.Decide(now, jobqueue.Failure{Attempt: lease.Attempt, Limit: presenting.RenderAttemptLimit, Permanent: failure.Code != presenting.InfrastructureFailure})
	if !decision.GiveUp {
		rows, err := q.RequeuePresentingRenderJob(ctx, sqlc.RequeuePresentingRenderJobParams{
			AvailableAt: pgtype.Timestamptz{Time: decision.RetryAt, Valid: true}, ErrorCode: pgtype.Text{String: failure.Code, Valid: true}, ErrorMessage: pgtype.Text{String: failure.Message, Valid: true},
			TenantID: uuid(lease.TenantID), SpaceID: uuid(lease.SpaceID), DocumentID: uuid(lease.DocumentID), JobID: uuid(lease.JobID), AttemptCount: int32(lease.Attempt), LeaseOwner: pgtype.Text{String: lease.LeaseOwner, Valid: true}, LeaseToken: uuid(lease.LeaseToken),
		})
		if err != nil {
			return fmt.Errorf("requeue presenting render job: %w", err)
		}
		if rows != 1 {
			return presenting.ErrLeaseLost
		}
		if err := tx.Commit(ctx); err != nil {
			return fmt.Errorf("commit presenting render retry: %w", err)
		}
		return nil
	}
	rows, err := q.FailPresentingRenderJob(ctx, sqlc.FailPresentingRenderJobParams{
		ErrorCode: pgtype.Text{String: failure.Code, Valid: true}, ErrorMessage: pgtype.Text{String: failure.Message, Valid: true},
		TenantID: uuid(lease.TenantID), SpaceID: uuid(lease.SpaceID), DocumentID: uuid(lease.DocumentID), JobID: uuid(lease.JobID), AttemptCount: int32(lease.Attempt), LeaseOwner: pgtype.Text{String: lease.LeaseOwner, Valid: true}, LeaseToken: uuid(lease.LeaseToken),
	})
	if err != nil {
		return fmt.Errorf("fail presenting render job: %w", err)
	}
	if rows != 1 {
		return presenting.ErrLeaseLost
	}
	_, err = q.FailPresentingDocument(ctx, sqlc.FailPresentingDocumentParams{TenantID: uuid(lease.TenantID), SpaceID: uuid(lease.SpaceID), DocumentID: uuid(lease.DocumentID), JobID: uuid(lease.JobID), FailureCode: pgtype.Text{String: failure.Code, Valid: true}, FailureMessage: pgtype.Text{String: failure.Message, Valid: true}})
	if err != nil {
		return fmt.Errorf("fail presenting document: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit presenting render failure: %w", err)
	}
	return nil
}
