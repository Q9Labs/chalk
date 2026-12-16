package recorderfleetissuer

import (
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func (service *Service) Revoke(identity recorderfleet.NodeIdentity) error {
	if identity.ProviderID == "" || identity.WorkerID == "" || identity.BootGeneration == 0 {
		return ErrUnauthorized
	}
	now := service.now().UTC()
	return service.store.update(func(state *persistedState) error {
		current := state.Registrations[identity.ProviderID]
		if current == nil {
			return recordForeignRevocation(state, service.environment, identity, now)
		}
		if current.Identity != identity {
			return ErrUnauthorized
		}
		if current.RevokedAt == nil {
			current.RevokedAt = &now
		}
		return nil
	})
}

// recordForeignRevocation accepts the revocation of a worker another issuer registered, as when a meeting host rolls
// back to an earlier copy of this state. Such a worker can never bootstrap or renew here, so a revoked record is the
// truth, and it lets the fleet controller finish draining and delete the node. Only a complete identity, as the
// controller holds it, is recorded, and the record blocks only that boot of the node: see supersedesForeignRevocation.
func recordForeignRevocation(state *persistedState, environment string, identity recorderfleet.NodeIdentity, now time.Time) error {
	if _, err := utilities.ParseID(identity.WorkerID); err != nil {
		return ErrUnauthorized
	}
	if (recorderfleet.PoolKey{Environment: environment, Role: identity.Role}).Validate() != nil {
		return ErrUnauthorized
	}
	state.Registrations[identity.ProviderID] = &registration{
		Identity: identity, Certificates: make(map[string]certificateRecord), CurrentCertificates: make(map[string]string),
		RevokedAt: &now,
	}
	return nil
}

// supersedesForeignRevocation lets a later boot of the same node in the same role register over a foreign revocation.
// Register stores every request it accepts, so only a foreign revocation has an empty request.
func supersedesForeignRevocation(existing *registration, request recorderfleet.BootstrapRequest) bool {
	return existing.Request == (recorderfleet.BootstrapRequest{}) && existing.Identity.Role == request.Key.Role &&
		request.BootGeneration > existing.Identity.BootGeneration
}
