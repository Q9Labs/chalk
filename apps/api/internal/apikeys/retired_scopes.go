package apikeys

import (
	"slices"

	"github.com/q9labs/chalk/apps/api/internal/authentication"
)

// EffectiveScopes validates stored permissions after subtracting only explicitly retired scopes.
// Creation deliberately uses validScopes instead, so retired scopes cannot be added to new keys.
func EffectiveScopes(scopes []authentication.Scope) ([]authentication.Scope, error) {
	return validScopes(slices.DeleteFunc(slices.Clone(scopes), RetiredScope))
}

// RetiredScope reports whether scope is one Chalk used to issue and no longer checks. Credentials that were given one
// keep working without it.
func RetiredScope(scope authentication.Scope) bool {
	switch scope {
	case "integrations:read", "integrations:write", "integrations:delete", "users:read", "users:write", "users:delete", "audit_logs:read",
		"tenants:delete", "memberships:delete", "spaces:delete", "episodes:delete",
		"signing_keys:read", "signing_keys:write", "signing_keys:delete":
		return true
	default:
		return false
	}
}
