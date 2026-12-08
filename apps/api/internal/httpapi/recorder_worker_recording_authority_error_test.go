package httpapi

import (
	"bytes"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
)

func authorityErrorResponse(t *testing.T, err error) (*httptest.ResponseRecorder, string) {
	t.Helper()
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	recorder := httptest.NewRecorder()
	writeRecorderRecordingAuthorityError(recorder, httptest.NewRequest(http.MethodPost, "/internal/v1/recorder/bundles/commit", nil), err)
	return recorder, logs.String()
}

// On 8 Dec a bundle whose upload failed was committed anyway; storage had no object and the API answered a bare 500.
func TestACommitWithNoUploadedObjectIsATyped404(t *testing.T) {
	response, logs := authorityErrorResponse(t, fmt.Errorf("inspect recording object: %w", objectstorage.ErrObjectNotFound))
	if response.Code != http.StatusNotFound || !strings.Contains(response.Body.String(), "bundle.object_missing") {
		t.Fatalf("got %d %s, want 404 bundle.object_missing", response.Code, response.Body.String())
	}
	if logs != "" {
		t.Fatalf("a client-side refusal logged an error: %q", logs)
	}
}

func TestAnUnexpectedAuthorityFailureLogsItsCause(t *testing.T) {
	response, logs := authorityErrorResponse(t, fmt.Errorf("commit recording bundle: %w", errors.New("bundle index write failed")))
	if response.Code != http.StatusInternalServerError || !strings.Contains(response.Body.String(), "internal.error") {
		t.Fatalf("got %d %s, want 500 internal.error", response.Code, response.Body.String())
	}
	if strings.Contains(response.Body.String(), "bundle index") {
		t.Fatalf("the response leaked the cause: %s", response.Body.String())
	}
	for _, want := range []string{"event=http.failure", "code=internal.error", "bundle index write failed", "/internal/v1/recorder/bundles/commit"} {
		if !strings.Contains(logs, want) {
			t.Fatalf("log %q lacks %s", logs, want)
		}
	}
}
