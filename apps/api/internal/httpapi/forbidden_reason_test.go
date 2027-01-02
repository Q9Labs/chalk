package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/accessgrants"
	"github.com/q9labs/chalk/apps/api/internal/authorization"
	"github.com/q9labs/chalk/apps/api/internal/observability"
)

func forbiddenRequestLog(t *testing.T, ctx context.Context, handler http.Handler) map[string]any {
	t.Helper()
	var logs bytes.Buffer
	logged := observability.RequestMiddleware(slog.New(slog.NewJSONHandler(&logs, nil)))(handler)
	logged.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/v1/forbidden", nil).WithContext(ctx))
	var entry map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(logs.Bytes()), &entry); err != nil {
		t.Fatalf("expected one request log line, got %q: %v", logs.String(), err)
	}
	return entry
}

func TestForbiddenReasonsAreTheRegistryEnum(t *testing.T) {
	raw, err := os.ReadFile("../../../../observability/registry/areas/access.json")
	if err != nil {
		t.Fatal(err)
	}
	var area struct {
		Fields []struct {
			Name   string   `json:"name"`
			Values []string `json:"values"`
		} `json:"fields"`
	}
	if err := json.Unmarshal(raw, &area); err != nil {
		t.Fatal(err)
	}
	var registry []string
	for _, field := range area.Fields {
		if field.Name == "forbidden_reason" {
			registry = field.Values
		}
	}
	var ours []string
	for _, reason := range forbiddenReasons {
		ours = append(ours, string(reason))
	}
	if !slices.Equal(ours, registry) {
		t.Fatalf("forbidden reasons %v, registry forbidden_reason %v", ours, registry)
	}
}

func TestAnEndpointRefusalNamesItsRuleOnTheRequestRow(t *testing.T) {
	for name, tc := range map[string]struct {
		err  error
		want any
	}{
		"a named rule":                 {forbidden(forbiddenRouteMismatch), "route_mismatch"},
		"a missing Tenant permission":  {authorization.ErrForbidden, "tenant_permission"},
		"a missing seat capability":    {apiErrorParticipantCapabilityDenied, "capability_denied"},
		"a refusal no rule named":      {apiErrorForbidden, "other"},
		"a response that is not a 403": {apiErrorTenantNotFound, nil},
	} {
		entry := forbiddenRequestLog(t, context.Background(), http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			recordForbiddenReason(w, tc.err)
			writeAPIError(w, episodeLifecycleRules.apiError(tc.err))
		}))
		if entry["forbidden_reason"] != tc.want {
			t.Errorf("%s: forbidden_reason %v, want %v (row %v)", name, entry["forbidden_reason"], tc.want, entry)
		}
	}
	if !isForbidden(forbidden(forbiddenOther)) {
		t.Fatal("a named refusal must still be access.forbidden to callers")
	}
}

type activeAnswer struct {
	active bool
	err    error
}

func (a activeAnswer) AuthorizeActiveParticipant(context.Context, accessgrants.Subject) (accessgrants.Role, bool, error) {
	return accessgrants.Role{}, a.active, a.err
}

func TestAMediaRequestFromALeftOrReplacedSeatSaysWhich(t *testing.T) {
	ctx := accessgrants.WithSubject(context.Background(), accessgrants.Subject{})
	for answer, want := range map[activeAnswer]string{
		{active: false}: "participant_inactive",
		{err: accessgrants.ErrGenerationMismatch}: "generation_superseded",
	} {
		next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
		entry := forbiddenRequestLog(t, ctx, requireActiveParticipant(answer)(next))
		if entry["status"] != float64(http.StatusForbidden) || entry["error_code"] != "access.forbidden" || entry["forbidden_reason"] != want {
			t.Errorf("%+v: row %v, want a 403 access.forbidden with forbidden_reason %s", answer, entry, want)
		}
	}
}

func isForbidden(err error) bool {
	apiErr, ok := errorAsAPIError(err)
	return ok && apiErr == apiErrorForbidden
}
