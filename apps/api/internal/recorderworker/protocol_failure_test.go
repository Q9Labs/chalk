package recorderworker_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/recorderworker"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/recordingrender"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// providerText stands in for words an untrusted response can carry. None of it may reach a row.
const providerText = "AccessDenied bucket-chalk-secret signature=abc123"

func renderAuthority(t *testing.T) recordingrender.Authority {
	t.Helper()
	ids := make([]utilities.ID, 8)
	for i := range ids {
		id, err := utilities.NewID()
		if err != nil {
			t.Fatal(err)
		}
		ids[i] = id
	}
	return recordingrender.Authority{
		TenantID: ids[0], SpaceID: ids[1], EpisodeID: ids[2], RecordingID: ids[3], JobID: ids[4],
		RenderInputHandle: ids[5], KeyHandle: ids[6], ObjectHandle: ids[7], AttemptCount: 1, FencingGeneration: 1,
		CaptureEpoch: 1, EnvelopeDigest: make([]byte, sha256.Size), LeaseToken: "lease", LeaseOwner: "worker",
		LeaseExpiresAt: time.Now().Add(time.Minute),
	}
}

// renderFailureRow resolves a render input against an API that answers with body, and returns the
// error_detail the API would log for the failed attempt.
func renderFailureRow(t *testing.T, body string) string {
	t.Helper()
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(server.Close)
	base, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	client, err := recorderworker.NewControlPlaneClientWithURLAndUploader(base, server.Client(), server.Client())
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.ResolveRenderInput(t.Context(), renderAuthority(t))
	if err == nil {
		t.Fatal("a bad render input response was accepted")
	}
	var logs bytes.Buffer
	observability.LogRenderAttemptFailure(t.Context(), slog.New(slog.NewJSONHandler(&logs, nil)), recordingpipeline.FailureInput{
		ErrorCode: "render_resolve_input_failed", ErrorDetail: fmt.Errorf("resolve recording render input: %w", err).Error(),
	})
	var row struct {
		Detail string `json:"error_detail"`
	}
	if err := json.Unmarshal(logs.Bytes(), &row); err != nil {
		t.Fatal(err)
	}
	return row.Detail
}

// On 5 Dec a render failed with only "invalid recorder control-plane response", which the log
// store showed as [redacted]. The row now says which kind of response was wrong, and still
// carries no word from the response.
func TestARejectedRenderInputResponseSaysWhyWithoutProviderText(t *testing.T) {
	mismatched, err := json.Marshal(map[string]any{
		"schema_version": providerText, "transcription_mode": "disabled", "tenant_id": providerText,
	})
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct{ name, body, want string }{
		{"mismatched authority", string(mismatched), "resolve recording render input: invalid recorder control-plane response: response content rejected: [redacted]"},
		{"malformed body", `{"schema_version": ` + providerText, "resolve recording render input: invalid recorder control-plane response: response body malformed"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := renderFailureRow(t, tc.body)
			if got != tc.want {
				t.Fatalf("error_detail = %q, want %q", got, tc.want)
			}
			for _, word := range strings.Fields(providerText) {
				if strings.Contains(got, word) {
					t.Fatalf("error_detail %q carries provider text %q", got, word)
				}
			}
		})
	}
}

// The worker's own check names itself in the error text, which the database row keeps whole.
func TestARejectedRenderInputNamesTheFailedCheck(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"transcription_mode":"disabled","tenant_id":"` + providerText + `"}`))
	}))
	t.Cleanup(server.Close)
	base, _ := url.Parse(server.URL)
	client, err := recorderworker.NewControlPlaneClientWithURLAndUploader(base, server.Client(), server.Client())
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.ResolveRenderInput(t.Context(), renderAuthority(t))
	want := "invalid recorder control-plane response: response content rejected: recording render input authority mismatch"
	if err == nil || err.Error() != want {
		t.Fatalf("error = %v, want %q", err, want)
	}
}
