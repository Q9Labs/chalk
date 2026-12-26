package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

type readyChecker struct{}

func (readyChecker) Check(context.Context) error { return nil }

// A deploy reads which build is live from /readyz before it installs a recorder beside it.
func TestReadinessNamesTheBuildOnlyWhenItIsKnown(t *testing.T) {
	for _, revision := range []string{"0123456789abcdef0123456789abcdef01234567", ""} {
		response := httptest.NewRecorder()
		NewRouter(Options{Readiness: readyChecker{}, SourceRevision: revision}).
			ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/readyz", nil))
		var body map[string]any
		if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		got, named := body["revision"]
		if named != (revision != "") || named && got != revision {
			t.Errorf("revision %q: /readyz answered %v", revision, body)
		}
	}
}
