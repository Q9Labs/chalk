package recorderfleetissuer

import "github.com/q9labs/chalk/apps/api/internal/recorderfleet"

func (service *Service) Revoke(identity recorderfleet.NodeIdentity) error {
	if identity.ProviderID == "" || identity.WorkerID == "" || identity.BootGeneration == 0 {
		return ErrUnauthorized
	}
	now := service.now().UTC()
	return service.store.update(func(state *persistedState) error {
		current := state.Registrations[identity.ProviderID]
		if current == nil {
			// Another issuer registered this worker, as when a meeting host rolls back to an earlier copy of this state.
			// It can never bootstrap or renew here, so a revoked record is the truth, and it lets the fleet retire the node.
			state.Registrations[identity.ProviderID] = &registration{
				Identity: identity, Certificates: make(map[string]certificateRecord), CurrentCertificates: make(map[string]string),
				RevokedAt: &now,
			}
			return nil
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
