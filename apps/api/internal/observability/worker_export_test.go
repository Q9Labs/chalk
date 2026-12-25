package observability

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"go.opentelemetry.io/otel"
)

// workerOutput takes the log lines that the exporter still writes after its short shutdown, while the test reads them.
type workerOutput struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (o *workerOutput) Write(line []byte) (int, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.buffer.Write(line)
}

func (o *workerOutput) String() string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.buffer.String()
}

// restoreGlobals puts back what Start and StartRecorderWorker replace.
func restoreGlobals(t *testing.T) {
	t.Helper()
	logger, tracer, meter, logs := slog.Default(), otel.GetTracerProvider(), otel.GetMeterProvider(), otel.GetLoggerProvider()
	t.Cleanup(func() {
		slog.SetDefault(logger)
		otel.SetTracerProvider(tracer)
		otel.SetMeterProvider(meter)
		otel.SetLoggerProvider(logs)
	})
}

// Headers handed over in memory reach the store, and the variables a child process would
// inherit are not consulted for them. Every signal arrives gzipped.
func TestExportUsesHeadersHandedOverInMemory(t *testing.T) {
	restoreGlobals(t)
	t.Setenv("OTEL_EXPORTER_OTLP_LOGS_HEADERS", "Authorization=Bearer%20from-environment")
	var mu sync.Mutex
	seen := map[string]string{}
	sink := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		body, err := gzip.NewReader(request.Body)
		if err == nil {
			_, err = io.Copy(io.Discard, body)
		}
		mu.Lock()
		seen[request.URL.Path] = request.Header.Get("Authorization") + " " + request.Header.Get("X-Axiom-Dataset") + " " + request.Header.Get("Content-Encoding")
		if err != nil {
			seen[request.URL.Path] += " unreadable gzip: " + err.Error()
		}
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer sink.Close()

	runtime, err := Start(t.Context(), Config{OTLPEndpoint: sink.URL, OTLPInsecure: true, Service: "chalk-recorder-capture", OTLPHeaders: OTLPHeaders{
		Logs:    map[string]string{"Authorization": "Bearer in-memory-log", "X-Axiom-Dataset": "logs"},
		Traces:  map[string]string{"Authorization": "Bearer in-memory-trace", "X-Axiom-Dataset": "traces"},
		Metrics: map[string]string{"Authorization": "Bearer in-memory-metric", "X-Axiom-Dataset": "metrics"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	logger := New(Config{OTLPEndpoint: sink.URL, Service: "chalk-recorder-capture"}, nil).Logger()
	logger.Info("capture finished", "event", "recording.capture_finished")
	_, span := otel.Tracer("test").Start(context.Background(), "capture")
	span.End()
	counter, err := otel.Meter("test").Int64Counter("chalk.test.exports")
	if err != nil {
		t.Fatal(err)
	}
	counter.Add(t.Context(), 1)
	if err := runtime.Shutdown(t.Context()); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	for path, want := range map[string]string{"/v1/logs": "Bearer in-memory-log logs gzip", "/v1/traces": "Bearer in-memory-trace traces gzip", "/v1/metrics": "Bearer in-memory-metric metrics gzip"} {
		if seen[path] != want {
			t.Errorf("%s carried %q, want %q", path, seen[path], want)
		}
	}
}

func TestParseOTLPHeadersReadsTheExporterForm(t *testing.T) {
	got := ParseOTLPHeaders(" Authorization = Bearer%20abc%3D ,X-Axiom-Dataset=api,broken,=nameless,Bad Name=x")
	if len(got) != 2 || got["Authorization"] != "Bearer abc=" || got["X-Axiom-Dataset"] != "api" {
		t.Fatalf("headers = %v", got)
	}
	if ParseOTLPHeaders("") != nil || ParseOTLPHeaders("nothing") != nil {
		t.Fatal("a value with no pair must give no headers")
	}
}

func startRecorderWorker(t *testing.T, env map[string]string, source WorkerExportSource) (string, WorkerExport, int) {
	t.Helper()
	restoreGlobals(t)
	var output workerOutput
	calls := 0
	var used WorkerExport
	counted := source
	if source != nil {
		counted = func(ctx context.Context) (WorkerExport, error) {
			calls++
			export, err := source(ctx)
			used = export
			return export, err
		}
	}
	telemetry, err := StartRecorderWorker(t.Context(), "chalk-recorder-capture", func(name string) string { return env[name] }, &output, counted)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 0)
	defer cancel()
	_ = telemetry.runtime.Shutdown(ctx)
	return output.String(), used, calls
}

func TestARecorderWorkerSaysWhereItsTelemetryGoes(t *testing.T) {
	offered := WorkerExport{Endpoint: "https://127.0.0.1:1", Headers: OTLPHeaders{
		Logs: map[string]string{"Authorization": "Bearer synthetic-token"}, Traces: map[string]string{"a": "b"}, Metrics: map[string]string{"a": "b"},
	}}
	t.Run("the unit's own endpoint wins and the control plane is not asked", func(t *testing.T) {
		output, _, calls := startRecorderWorker(t, map[string]string{"CHALK_RECORDER_OTLP_ENDPOINT": "https://127.0.0.1:1"}, func(context.Context) (WorkerExport, error) { return offered, nil })
		if calls != 0 || !strings.Contains(output, "event=recorder.telemetry_export source=unit exporting=true") {
			t.Fatalf("calls=%d output=%s", calls, output)
		}
	})
	t.Run("a node with no endpoint exports where the control plane says", func(t *testing.T) {
		output, used, calls := startRecorderWorker(t, nil, func(context.Context) (WorkerExport, error) { return offered, nil })
		if calls != 1 || !used.Enabled() || !strings.Contains(output, "source=control_plane exporting=true") {
			t.Fatalf("calls=%d output=%s", calls, output)
		}
		if strings.Contains(output, "synthetic-token") {
			t.Fatal("the ingest token reached the log")
		}
	})
	t.Run("an API that offers nothing leaves export off with the reason", func(t *testing.T) {
		output, _, _ := startRecorderWorker(t, nil, func(context.Context) (WorkerExport, error) { return WorkerExport{}, nil })
		if !strings.Contains(output, "source=control_plane exporting=false reason=not_offered") {
			t.Fatalf("output=%s", output)
		}
	})
	t.Run("an unreachable control plane never stops the worker", func(t *testing.T) {
		output, _, calls := startRecorderWorker(t, nil, func(context.Context) (WorkerExport, error) {
			return WorkerExport{}, errors.New("dial tcp 10.0.0.1:9443: connect: connection refused")
		})
		if calls != workerExportAttempts || !strings.Contains(output, "exporting=false reason=control_plane_unavailable") || strings.Contains(output, "10.0.0.1") {
			t.Fatalf("calls=%d output=%s", calls, output)
		}
	})
	t.Run("a refusal is asked once, so a turned-away node starts at once", func(t *testing.T) {
		output, _, calls := startRecorderWorker(t, nil, func(context.Context) (WorkerExport, error) {
			return WorkerExport{}, fmt.Errorf("%w: HTTP 401", ErrWorkerExportRefused)
		})
		if calls != 1 || !strings.Contains(output, "exporting=false reason=refused") {
			t.Fatalf("calls=%d output=%s", calls, output)
		}
	})
	t.Run("a controller without a source keeps the old behaviour", func(t *testing.T) {
		output, _, _ := startRecorderWorker(t, nil, nil)
		if !strings.Contains(output, "source=none exporting=false reason=no_endpoint") {
			t.Fatalf("output=%s", output)
		}
	})
}
