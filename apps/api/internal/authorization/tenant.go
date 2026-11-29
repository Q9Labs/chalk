package authorization

import (
	"context"
	"errors"
	"fmt"

	"github.com/q9labs/chalk/apps/api/internal/authentication"
	"github.com/q9labs/chalk/apps/api/internal/memberships"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

var (
	ErrUnauthenticated = errors.New("unauthenticated")
	ErrForbidden       = errors.New("forbidden")
	ErrInvalidTenantID = errors.New("invalid tenant id")
)

type TenantMembershipReader interface {
	GetTenantMembershipForUser(ctx context.Context, tenantID utilities.ID, userID utilities.ID) (memberships.Membership, error)
}

type TenantReader interface {
	GetTenant(context.Context, utilities.ID) (tenants.Tenant, error)
}

type TenantPolicy struct {
	tenants     TenantReader
	memberships TenantMembershipReader
}

type TenantPermission struct {
	Scope            authentication.Scope
	AdditionalScopes []authentication.Scope
	MinimumRole      memberships.Role
}

func (p TenantPermission) scopes() []authentication.Scope {
	return append([]authentication.Scope{p.Scope}, p.AdditionalScopes...)
}

func hasScopes(principal authentication.Principal, scopes []authentication.Scope) bool {
	for _, scope := range scopes {
		if !principal.HasScope(scope) {
			return false
		}
	}
	return true
}

func NewTenantPolicy(memberships TenantMembershipReader, tenants TenantReader) TenantPolicy {
	return TenantPolicy{memberships: memberships, tenants: tenants}
}

func (p TenantPolicy) AuthorizeTenant(ctx context.Context, principal authentication.Principal, tenantID utilities.ID, permission TenantPermission) error {
	if tenantID.IsZero() {
		return ErrInvalidTenantID
	}
	if !principal.IsAuthenticated() {
		return ErrUnauthenticated
	}

	switch principal.Kind {
	case authentication.PrincipalSystem:
		return nil
	case authentication.PrincipalService:
		if !hasScopes(principal, permission.scopes()) || p.tenants == nil {
			return ErrForbidden
		}
		tenant, err := p.tenants.GetTenant(ctx, tenantID)
		if errors.Is(err, tenants.ErrTenantNotFound) {
			return ErrForbidden
		}
		if err != nil {
			return fmt.Errorf("get service Tenant ownership: %w", err)
		}
		if tenant.CreatedByServiceID == nil || *tenant.CreatedByServiceID != principal.ServiceID {
			return ErrForbidden
		}
		return nil
	case authentication.PrincipalAPIKey:
		return authorizeTenantCredential(principal, principal.APIKeyID, tenantID, permission)
	case authentication.PrincipalOAuth:
		return authorizeTenantCredential(principal, principal.GrantID, tenantID, permission)
	case authentication.PrincipalUser:
		return p.authorizeTenantUser(ctx, principal, tenantID, permission.MinimumRole)
	default:
		return ErrUnauthenticated
	}
}

// authorizeTenantCredential covers tenant-bound credentials (API keys and MCP
// OAuth grants): the Tenant must match and the credential must hold the scope.
func authorizeTenantCredential(principal authentication.Principal, credentialID utilities.ID, tenantID utilities.ID, permission TenantPermission) error {
	if credentialID.IsZero() || principal.TenantID.IsZero() {
		return ErrUnauthenticated
	}
	if principal.TenantID.String() != tenantID.String() {
		return ErrForbidden
	}
	if !hasScopes(principal, permission.scopes()) {
		return ErrForbidden
	}

	return nil
}

func (p TenantPolicy) authorizeTenantUser(ctx context.Context, principal authentication.Principal, tenantID utilities.ID, minimumRole memberships.Role) error {
	if principal.UserID.IsZero() {
		return ErrUnauthenticated
	}
	if p.memberships == nil {
		return ErrForbidden
	}

	membership, err := p.memberships.GetTenantMembershipForUser(ctx, tenantID, principal.UserID)
	if errors.Is(err, memberships.ErrMembershipNotFound) {
		return ErrForbidden
	}
	if err != nil {
		return fmt.Errorf("get tenant membership: %w", err)
	}
	if !RoleAllows(membership.Role, minimumRole) {
		return ErrForbidden
	}

	return nil
}

func RoleAllows(actual memberships.Role, minimum memberships.Role) bool {
	return roleRank(actual) >= roleRank(minimum) && roleRank(minimum) > 0
}

func roleRank(role memberships.Role) int {
	switch role {
	case memberships.RoleOwner:
		return 3
	case memberships.RoleCollaborator:
		return 2
	case memberships.RoleObserver:
		return 1
	default:
		return 0
	}
}
