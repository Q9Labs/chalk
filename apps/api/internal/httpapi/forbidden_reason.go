package httpapi

import (
	"errors"
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/authorization"
	"github.com/q9labs/chalk/apps/api/internal/observability"
)

// forbiddenReason is why the API answered access.forbidden or participant.capability_denied. The values are the
// registry's forbidden_reason enum (observability/registry/areas/access.json),
// and the request's http.request row carries one, so a refusal in production
// says which rule refused it without changing the public response.
type forbiddenReason string

const (
	forbiddenParticipantInactive  forbiddenReason = "participant_inactive"
	forbiddenGenerationSuperseded forbiddenReason = "generation_superseded"
	forbiddenRouteMismatch        forbiddenReason = "route_mismatch"
	forbiddenTenantPermission     forbiddenReason = "tenant_permission"
	forbiddenCapabilityDenied     forbiddenReason = "capability_denied"
	forbiddenOther                forbiddenReason = "other"
)

var forbiddenReasons = []forbiddenReason{forbiddenParticipantInactive, forbiddenGenerationSuperseded, forbiddenRouteMismatch, forbiddenTenantPermission, forbiddenCapabilityDenied, forbiddenOther}

// forbiddenError is access.forbidden with the rule that refused it. It unwraps
// to apiErrorForbidden, so callers and the response see the same error.
type forbiddenError struct{ reason forbiddenReason }

func (err forbiddenError) Error() string { return apiErrorForbidden.Code }
func (err forbiddenError) Unwrap() error { return apiErrorForbidden }

func forbidden(reason forbiddenReason) error { return forbiddenError{reason: reason} }

// writeForbidden answers access.forbidden from a middleware, naming the rule.
func writeForbidden(w http.ResponseWriter, reason forbiddenReason) {
	observability.RecordForbiddenReason(w, string(reason))
	writeAPIError(w, apiErrorForbidden)
}

// recordFailureCause adds what is behind an endpoint's failure to its request
// row: the provider's answer, and the rule behind an access.forbidden.
func recordFailureCause(w http.ResponseWriter, err error) {
	observability.RecordUpstream(w, err)
	recordForbiddenReason(w, err)
}

// recordForbiddenReason names the rule behind an endpoint's access.forbidden.
// A refusal no rule named is recorded as other when the error is written.
func recordForbiddenReason(w http.ResponseWriter, err error) {
	var refused forbiddenError
	switch {
	case errors.As(err, &refused):
		observability.RecordForbiddenReason(w, string(refused.reason))
	case errors.Is(err, authorization.ErrForbidden):
		observability.RecordForbiddenReason(w, string(forbiddenTenantPermission))
	case errors.Is(err, apiErrorParticipantCapabilityDenied):
		observability.RecordForbiddenReason(w, string(forbiddenCapabilityDenied))
	}
}
