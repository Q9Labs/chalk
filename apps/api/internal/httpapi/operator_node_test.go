package httpapi

import (
	"context"
	"crypto/sha256"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

type nodeReadiness struct{ asked string }

func (r *nodeReadiness) Check(ctx context.Context) error {
	r.asked = "node:" + mediaplane.OperatorNode(ctx)
	return nil
}

// Only a request with the operator token may name a media node, and one that may not is refused, so a proof never passes
// on another node. /readyz stands in for any route behind the router.
func TestOnlyTheOperatorTokenNamesAMediaNode(t *testing.T) {
	hash := sha256.Sum256([]byte("operator token"))
	cases := map[string]struct {
		headers map[string]string
		expect  []byte
		status  int
		asked   string
	}{
		"no node named":                       {nil, hash[:], http.StatusOK, "node:"},
		"the operator":                        {map[string]string{operatorNodeHeader: "fra1-a", operatorTokenHeader: "operator token"}, hash[:], http.StatusOK, "node:fra1-a"},
		"no token":                            {map[string]string{operatorNodeHeader: "fra1-a"}, hash[:], http.StatusForbidden, ""},
		"a wrong token":                       {map[string]string{operatorNodeHeader: "fra1-a", operatorTokenHeader: "guess"}, hash[:], http.StatusForbidden, ""},
		"a Tenant key":                        {map[string]string{operatorNodeHeader: "fra1-a", "Authorization": "Bearer operator token"}, hash[:], http.StatusForbidden, ""},
		"an API that has no operator token":   {map[string]string{operatorNodeHeader: "fra1-a", operatorTokenHeader: "operator token"}, nil, http.StatusForbidden, ""},
		"an operator with an impossible name": {map[string]string{operatorNodeHeader: "Fra1 A", operatorTokenHeader: "operator token"}, hash[:], http.StatusBadRequest, ""},
	}
	for name, test := range cases {
		readiness, response := &nodeReadiness{}, httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodGet, "/readyz", nil)
		for header, value := range test.headers {
			request.Header.Set(header, value)
		}
		NewRouter(Options{Readiness: readiness, OperatorReadTokenSHA256: test.expect}).ServeHTTP(response, request)
		if response.Code != test.status || readiness.asked != test.asked {
			t.Errorf("%s: answered %d and asked for %q, want %d and %q", name, response.Code, readiness.asked, test.status, test.asked)
		}
	}
}
