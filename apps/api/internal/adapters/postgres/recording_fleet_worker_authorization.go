package postgres

import (
	"context"
	"fmt"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

func (r RecordingFleetAuthorityRepository) AuthorizeWorker(ctx context.Context, environment string, identity workeridentity.Identity) error {
	if r.queries == nil {
		return recorderfleet.ErrProviderUnavailable
	}
	authorized, err := r.queries.AuthorizeRecordingFleetWorker(ctx, sqlc.AuthorizeRecordingFleetWorkerParams{
		Environment: environment, Role: string(identity.Role), WorkerID: uuid(identity.WorkerID), ProcessID: nullableUUID(identity.ProcessID),
	})
	if err != nil {
		return fmt.Errorf("authorize recording fleet worker: %w", err)
	}
	if !authorized {
		return r.unboundWorkerError(ctx, environment, identity)
	}
	return nil
}

func (r RecordingFleetAuthorityRepository) AuthorizeWorkerClaim(ctx context.Context, environment string, identity workeridentity.Identity) error {
	if r.queries == nil {
		return recorderfleet.ErrProviderUnavailable
	}
	claim, err := r.queries.AuthorizeRecordingFleetWorkerClaim(ctx, sqlc.AuthorizeRecordingFleetWorkerClaimParams{
		Environment: environment, Role: string(identity.Role), WorkerID: uuid(identity.WorkerID), ColocatedEnabled: r.colocatedGrace > 0, ProcessID: nullableUUID(identity.ProcessID),
	})
	if err != nil {
		return fmt.Errorf("authorize recording fleet worker claim: %w", err)
	}
	if claim.AdmissionClosed {
		return recorderfleet.ErrAdmissionClosed
	}
	if !claim.Authorized {
		return r.unboundWorkerError(ctx, environment, identity)
	}
	return nil
}

// unboundWorkerError says why a worker has no usable binding: ErrNodeRevoked when its binding is marked
// revoked, ErrProcessReplaced when another process of the worker registered, ErrNodeNotFound otherwise (no row yet, or
// readiness not fresh), and the query's own error when the answer is unknown. Only the first is permanent.
func (r RecordingFleetAuthorityRepository) unboundWorkerError(ctx context.Context, environment string, identity workeridentity.Identity) error {
	revoked, err := r.queries.RecordingFleetWorkerRevoked(ctx, sqlc.RecordingFleetWorkerRevokedParams{
		Environment: environment, Role: string(identity.Role), WorkerID: uuid(identity.WorkerID),
	})
	if err != nil {
		return fmt.Errorf("check recording fleet worker revocation: %w", err)
	}
	if revoked {
		return recorderfleet.ErrNodeRevoked
	}
	if !identity.ProcessID.IsZero() {
		replaced, err := r.queries.RecordingCaptureProcessReplaced(ctx, sqlc.RecordingCaptureProcessReplacedParams{WorkerID: uuid(identity.WorkerID), ProcessID: uuid(identity.ProcessID)})
		if err != nil {
			return fmt.Errorf("check recorder process: %w", err)
		}
		if replaced {
			return recorderfleet.ErrProcessReplaced
		}
	}
	return recorderfleet.ErrNodeNotFound
}
