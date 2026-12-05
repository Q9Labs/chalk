package recorderworker_test

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/httpapi"
	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/recorderworker"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// unusedRecorderWorkerService fails the test if a telemetry request reaches the job service.
type unusedRecorderWorkerService struct{ httpapi.RecorderWorkerService }

type recorderWorkerVerifier struct{ refuse bool }

func (v recorderWorkerVerifier) Verify(*http.Request) (workeridentity.Identity, error) {
	if v.refuse {
		return workeridentity.Identity{}, errors.New("no client certificate")
	}
	workerID, err := utilities.NewID()
	return workeridentity.Identity{Role: workeridentity.RoleCapture, WorkerID: workerID}, err
}

func telemetryClient(t *testing.T, export observability.WorkerExport, verifier recorderWorkerVerifier, routes bool) *recorderworker.ControlPlaneClient {
	t.Helper()
	handler := http.NotFoundHandler()
	if routes {
		handler = httpapi.NewPrivateWorkerRouter(nil, httpapi.Options{
			Capabilities: httpapi.CapabilityStatus{Recording: true}, RecorderWorker: unusedRecorderWorkerService{},
			RecorderWorkerVerifier: verifier, RecorderWorkerTelemetry: export,
		})
	}
	server := httptest.NewTLSServer(handler)
	t.Cleanup(server.Close)
	base, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	client, err := recorderworker.NewControlPlaneClientWithURLAndUploader(base, server.Client(), server.Client())
	if err != nil {
		t.Fatal(err)
	}
	return client
}

// The API's own ingest headers sit beside the recorder workers' grant in its environment.
var apiEnvironment = map[string]string{
	"OTEL_EXPORTER_OTLP_LOGS_HEADERS":            "Authorization=Bearer%20synthetic-api-log-token,X-Axiom-Dataset=api-logs",
	"OTEL_EXPORTER_OTLP_TRACES_HEADERS":          "Authorization=Bearer%20synthetic-api-trace-token,X-Axiom-Dataset=api-traces",
	"OTEL_EXPORTER_OTLP_METRICS_HEADERS":         "Authorization=Bearer%20synthetic-api-metric-token,X-Axiom-Dataset=api-metrics",
	"CHALK_RECORDER_WORKER_OTLP_LOGS_HEADERS":    "Authorization=Bearer%20synthetic-log-token,X-Axiom-Dataset=api-logs",
	"CHALK_RECORDER_WORKER_OTLP_TRACES_HEADERS":  "Authorization=Bearer%20synthetic-trace-token,X-Axiom-Dataset=api-traces",
	"CHALK_RECORDER_WORKER_OTLP_METRICS_HEADERS": "Authorization=Bearer%20synthetic-metric-token,X-Axiom-Dataset=api-metrics",
}

func apiExport() observability.WorkerExport {
	return observability.NewWorkerExport("https://otlp.example", func(name string) string { return apiEnvironment[name] })
}

// A node of the on-demand fleet has no ingest token in its image, user data or unit, so its
// recorder rows never reached the log store. It gets the workers' grant over its mTLS identity.
func TestAWorkerWithoutAnEndpointGetsTheWorkerGrantFromTheControlPlane(t *testing.T) {
	want := apiExport()
	if !want.Enabled() || want.Headers.Logs["Authorization"] != "Bearer synthetic-log-token" || want.Headers.Logs["X-Axiom-Dataset"] != "api-logs" {
		t.Fatalf("the export did not read the workers' grant: %+v", want.Headers)
	}
	got, err := telemetryClient(t, want, recorderWorkerVerifier{}, true).TelemetryExport(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("worker export = %+v, want the API's %+v", got, want)
	}
}

func TestTheControlPlaneOffersNoExportWhenTheAPIHasNone(t *testing.T) {
	for name, export := range map[string]observability.WorkerExport{
		"no endpoint": observability.NewWorkerExport("", func(string) string { return "Authorization=Bearer%20x" }),
		"plain http":  observability.NewWorkerExport("http://otlp.example", func(string) string { return "Authorization=Bearer%20x" }),
		"a signal missing": observability.NewWorkerExport("https://otlp.example", func(name string) string {
			return map[string]string{"CHALK_RECORDER_WORKER_OTLP_LOGS_HEADERS": "Authorization=Bearer%20x"}[name]
		}),
		// A token leaked from a worker must not be one the API and Sync export with.
		"only the API's own headers": observability.NewWorkerExport("https://otlp.example", func(name string) string {
			if strings.HasPrefix(name, "OTEL_EXPORTER_OTLP_") {
				return apiEnvironment[name]
			}
			return ""
		}),
		"malformed headers": observability.NewWorkerExport("https://otlp.example", func(string) string { return "no pair here" }),
	} {
		t.Run(name, func(t *testing.T) {
			if export.Enabled() {
				t.Fatalf("export %+v is enabled", export)
			}
			got, err := telemetryClient(t, export, recorderWorkerVerifier{}, true).TelemetryExport(t.Context())
			if err != nil || got.Enabled() {
				t.Fatalf("export = %+v, %v; want none and no error", got, err)
			}
		})
	}
}

// A worker on an API that predates the route keeps running without export.
func TestAnOlderControlPlaneLeavesExportOff(t *testing.T) {
	got, err := telemetryClient(t, apiExport(), recorderWorkerVerifier{}, false).TelemetryExport(t.Context())
	if err != nil || got.Enabled() {
		t.Fatalf("export = %+v, %v; want none and no error", got, err)
	}
}

func TestTheControlPlaneGivesNoExportToAnUnauthenticatedCaller(t *testing.T) {
	got, err := telemetryClient(t, apiExport(), recorderWorkerVerifier{refuse: true}, true).TelemetryExport(t.Context())
	if !errors.Is(err, observability.ErrWorkerExportRefused) || got.Enabled() {
		t.Fatalf("export = %+v, %v; want a refusal the worker does not retry", got, err)
	}
}
