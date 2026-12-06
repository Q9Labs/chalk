package episodes

import "errors"

var ErrIdentityKindConflict = errors.New("episode participant identity kind conflicts with the registered identity")
var ErrAgentSeatForbidden = errors.New("only a Tenant API key or service may hold an agent participant's seat")

type AdmissionMode string

type IdentityKind string

const (
	AdmissionPolicy AdmissionMode = "policy"
	AdmissionDirect AdmissionMode = "direct"

	IdentityKindUser  IdentityKind = "user"
	IdentityKindAgent IdentityKind = "agent"
)

// AuthorizeAgentSeat is the one Agent policy: admitting an agent identity and issuing any credential for an agent's
// seat need a backend caller (a Tenant API key or service), never a person's session.
func AuthorizeAgentSeat(agent bool, backend bool) error {
	if agent && !backend {
		return ErrAgentSeatForbidden
	}
	return nil
}
