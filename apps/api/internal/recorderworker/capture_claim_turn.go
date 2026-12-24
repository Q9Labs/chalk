package recorderworker

import (
	"context"
	"errors"
	"fmt"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// nextClaim waits for this slot's turn, then asks for work until there is some. The turn passes to another idle slot
// the moment a claim succeeds, so two captures that start together are both taken at once.
func (d *CaptureDaemon) nextClaim(ctx context.Context) (ClaimResult, error) {
	select {
	case d.claimTurn <- struct{}{}:
		defer func() { <-d.claimTurn }()
	case <-ctx.Done():
		return ClaimResult{}, d.claimStopped(ctx.Err())
	}
	for {
		claimRequestID, err := utilities.NewID()
		if err != nil {
			return ClaimResult{}, fmt.Errorf("create recorder claim request id: %w", err)
		}
		claim, err := d.claimJob(ctx, claimRequestID)
		switch {
		case err == nil:
			return claim, nil
		case errors.Is(err, ErrWorkerDraining) || d.admissionClosed.Load():
			d.CloseAdmission()
			return ClaimResult{}, ErrWorkerDraining
		case !errors.Is(err, ErrNoWork):
			return ClaimResult{}, fmt.Errorf("claim recorder capture job: %w", err)
		}
		if err := d.config.Wait(ctx, d.config.NoWorkWait); err != nil {
			return ClaimResult{}, d.claimStopped(err)
		}
	}
}

func (d *CaptureDaemon) claimStopped(err error) error {
	if d.admissionClosed.Load() {
		return ErrWorkerDraining
	}
	return errors.Join(ErrCaptureDaemonStopped, err)
}
