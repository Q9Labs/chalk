package httpapi

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// A worker that is offered no export can only tell its own journal, so this row is the only sign of it
// in the log store.
func TestTheAPILogsWhetherARecorderWorkerGotATelemetryExport(t *testing.T) {
	workerID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	identity := workeridentity.Identity{Role: workeridentity.RoleCapture, WorkerID: workerID}
	offered := observability.NewWorkerExport("https://otlp.example", func(string) string { return "Authorization=Bearer%20synthetic-secret" })
	for _, test := range []struct {
		name   string
		export observability.WorkerExport
		status int
		want   []string
	}{
		{"no grant", observability.WorkerExport{}, http.StatusNoContent, []string{`"level":"WARN"`, `"exporting":false`, `"reason":"not_offered"`}},
		{"a grant", offered, http.StatusOK, []string{`"level":"INFO"`, `"exporting":true`}},
	} {
		t.Run(test.name, func(t *testing.T) {
			var logs bytes.Buffer
			previous := slog.Default()
			slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
			t.Cleanup(func() { slog.SetDefault(previous) })

			router := NewRecorderTelemetryRouter(struct{ RecorderWorkerService }{}, stubRecorderWorkerVerifier{identity, nil}, test.export)
			request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, recorderprotocol.RouteTelemetry.Path(), strings.NewReader("{}"))
			request.Header.Set("Content-Type", "application/json")
			response := httptest.NewRecorder()
			router.ServeHTTP(response, request)

			if response.Code != test.status {
				t.Fatalf("status = %d, want %d", response.Code, test.status)
			}
			for _, want := range append(test.want, `"event":"recorder.telemetry_export"`, `"role":"capture"`, workerID.String()) {
				if !strings.Contains(logs.String(), want) {
					t.Errorf("log %s lacks %s", logs.String(), want)
				}
			}
			if strings.Contains(logs.String(), "synthetic-secret") {
				t.Error("the log carries the ingest token")
			}
		})
	}
}
