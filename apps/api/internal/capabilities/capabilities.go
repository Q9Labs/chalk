// Package capabilities is the closed list of switches a role can hold, and the
// roles every new Space starts with. The lists come from contract/schema/sync-v1.json.
package capabilities

import "slices"

// Role is a role bundle seeded with each Space. Role names are defaults, not
// authority checks; customers may rename or extend them after creation.
type Role struct {
	Name         string   `json:"name"`
	Capabilities []string `json:"capabilities"`
}

// All returns every capability in contract order.
func All() []string {
	return slices.Clone(all)
}

// Known reports whether name is a capability.
func Known(name string) bool {
	return slices.Contains(all, name)
}

// DefaultRoles returns a fresh copy, so a caller cannot change package state.
func DefaultRoles() []Role {
	roles := make([]Role, 0, len(defaultRoles))
	for _, role := range defaultRoles {
		roles = append(roles, Role{Name: role.Name, Capabilities: slices.Clone(role.Capabilities)})
	}
	return roles
}
