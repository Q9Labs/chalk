package httpapi

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/chatattachments"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

const corsTestTenant = "12345678-1234-4234-8234-123456789abc"

func corsRouteTestRouter(t *testing.T) http.Handler {
	t.Helper()
	tenantID, err := utilities.ParseID(corsTestTenant)
	if err != nil {
		t.Fatal(err)
	}
	return NewRouter(Options{
		CORS: CORSOptions{
			AllowedOrigins: []string{"https://deployment.example"},
			TenantOrigins:  corsTenantOriginProbe{tenantID: {"https://tenant.example": true}},
		},
		ChatParticipants: corsParticipantProbe{subject: chatattachments.Subject{TenantID: tenantID, ParticipantGeneration: 1}},
	})
}

func corsRouteRequest(method, path, origin, requestMethod, token string) *http.Request {
	request := httptest.NewRequest(method, path, nil)
	request.Header.Set("Origin", origin)
	if requestMethod != "" {
		request.Header.Set("Access-Control-Request-Method", requestMethod)
	}
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	return request
}

// A Tenant's allowed origin works on the tenant-free routes its embedding page calls
// with a participant sync credential, and nowhere else.
func TestTenantOriginOnTenantFreeParticipantRoutes(t *testing.T) {
	router := corsRouteTestRouter(t)
	for _, tc := range []struct {
		name, method, path, origin, requestMethod, token string
		wantStatus                                       int
		wantOrigin                                       string
	}{
		{"formats preflight", http.MethodOptions, "/v1/presenting/formats", "https://tenant.example", http.MethodGet, "", http.StatusNoContent, "https://tenant.example"},
		{"formats request", http.MethodGet, "/v1/presenting/formats", "https://tenant.example", "", "sync", 0, "https://tenant.example"},
		{"formats request from another origin", http.MethodGet, "/v1/presenting/formats", "https://other.example", "", "sync", 0, ""},
		{"formats request without a credential", http.MethodGet, "/v1/presenting/formats", "https://tenant.example", "", "", 0, ""},
		{"whiteboard file preflight", http.MethodOptions, "/v1/whiteboard/scenes/s1/files/f1/finalize", "https://tenant.example", http.MethodPost, "", http.StatusNoContent, "https://tenant.example"},
		{"whiteboard file request", http.MethodGet, "/v1/whiteboard/files/f1/download", "https://tenant.example", "", "sync", 0, "https://tenant.example"},
		{"whiteboard file with an escaped slash", http.MethodGet, "/v1/whiteboard/files/a%2Fb/download", "https://tenant.example", "", "sync", 0, "https://tenant.example"},
		{"preflight for a method the route lacks", http.MethodOptions, "/v1/presenting/formats", "https://tenant.example", http.MethodDelete, "", http.StatusForbidden, ""},
		{"other tenant-free route stays deployment-only", http.MethodOptions, "/v1/public/space-invite-arrival", "https://tenant.example", http.MethodPost, "", http.StatusForbidden, ""},
		{"deployment origin", http.MethodOptions, "/v1/presenting/formats", "https://deployment.example", http.MethodGet, "", http.StatusNoContent, "https://deployment.example"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := httptest.NewRecorder()
			router.ServeHTTP(response, corsRouteRequest(tc.method, tc.path, tc.origin, tc.requestMethod, tc.token))
			if tc.wantStatus != 0 && response.Code != tc.wantStatus {
				t.Fatalf("status=%d, want %d", response.Code, tc.wantStatus)
			}
			if got := response.Header().Get("Access-Control-Allow-Origin"); got != tc.wantOrigin {
				t.Fatalf("allow-origin=%q, want %q", got, tc.wantOrigin)
			}
		})
	}
}

func TestCredentialFreeRouteAnswersAnyOriginWithoutCredentials(t *testing.T) {
	response := httptest.NewRecorder()
	corsRouteTestRouter(t).ServeHTTP(response, corsRouteRequest(http.MethodGet, "/v1/whiteboard/files/availability", "https://ops.example", "", ""))
	if response.Code != http.StatusOK {
		t.Fatalf("status=%d", response.Code)
	}
	if got := response.Header().Get("Access-Control-Allow-Origin"); got != "*" {
		t.Fatalf("allow-origin=%q, want *", got)
	}
	if got := response.Header().Get("Access-Control-Allow-Credentials"); got != "" {
		t.Fatalf("allow-credentials=%q, want none", got)
	}
}

// Every credential-free CORS route must exist and take no credential, so the list
// can never open a credentialed route to every origin.
func TestCredentialFreeCORSRoutesTakeNoCredential(t *testing.T) {
	contracts := map[string]APIRouteContract{}
	for _, contract := range PreviewRouteContracts() {
		contracts[contract.Method+" "+contract.Path] = contract
	}
	for route := range credentialFreeCORSRoutes {
		contract, ok := contracts[route]
		if !ok {
			t.Fatalf("%s is not a route", route)
		}
		if contract.Auth != "" || contract.Permission != nil {
			t.Fatalf("%s takes a credential (auth=%q)", route, contract.Auth)
		}
	}
}
