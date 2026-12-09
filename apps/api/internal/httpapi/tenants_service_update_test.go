package httpapi

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/authentication"
)

func serviceTenantPatch(body string) *http.Request {
	request := httptest.NewRequest(http.MethodPatch, "/v1/tenants/x", strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	principal := authentication.Principal{Kind: authentication.PrincipalService, ServiceID: "dashboard"}
	return request.WithContext(authentication.ContextWithPrincipal(request.Context(), principal))
}

func TestServiceTenantUpdateMayRenameTheTenant(t *testing.T) {
	body, err := decodeUpdateTenantBody(serviceTenantPatch(`{"name":"Q9 Labs","transcript_language":"en"}`))
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !body.Name.Set || body.Name.Value == nil || *body.Name.Value != "Q9 Labs" {
		t.Fatalf("name = %+v, want Q9 Labs", body.Name)
	}
	if !body.TranscriptLanguage.Set {
		t.Fatal("transcript_language was dropped")
	}
}

func TestServiceTenantUpdateRefusesOtherSettings(t *testing.T) {
	// The forbidden field wins even when an allowed field in the same body is malformed.
	for _, payload := range []string{`{"logo_key":"x"}`, `{"name":"Q9","website":null}`, `{"name":7,"storage_provider_config":{}}`} {
		if _, err := decodeUpdateTenantBody(serviceTenantPatch(payload)); !errors.Is(err, apiErrorForbidden) {
			t.Fatalf("%s: err = %v, want forbidden", payload, err)
		}
	}
	if _, err := decodeUpdateTenantBody(serviceTenantPatch(`{"name":7}`)); !errors.Is(err, apiErrorInvalidRequest) {
		t.Fatalf("malformed name: err = %v, want invalid request", err)
	}
}
