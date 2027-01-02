package apikeys_test

import (
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/apikeys"
	"github.com/q9labs/chalk/apps/api/internal/authentication"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// A key issued before these scopes were retired keeps its other permissions, and no new key can ask for one.
func TestRetiredScopes(t *testing.T) {
	tenantID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	for _, scope := range []authentication.Scope{
		"tenants:delete", "memberships:delete", "spaces:delete", "episodes:delete",
		"signing_keys:read", "signing_keys:write", "signing_keys:delete",
	} {
		t.Run(string(scope), func(t *testing.T) {
			scopes := []authentication.Scope{scope, authentication.ScopeSpacesRead}
			got, err := apikeys.EffectiveScopes(scopes)
			if err != nil || !slices.Equal(got, []authentication.Scope{authentication.ScopeSpacesRead}) {
				t.Fatalf("stored key keeps %v, error %v", got, err)
			}
			_, err = apikeys.NewService(nil, apikeys.Config{}).Create(t.Context(), apikeys.CreateInput{
				TenantID: tenantID, Name: "New key", Scopes: scopes, ExpiresAt: time.Now().Add(time.Hour),
			})
			if !errors.Is(err, apikeys.ErrInvalidScopes) {
				t.Fatalf("new key: %v, want invalid scopes", err)
			}
		})
	}
}
