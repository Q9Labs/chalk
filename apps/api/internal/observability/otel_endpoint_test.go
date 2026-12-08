package observability

import (
	"context"
	"strings"
	"sync"
	"testing"

	"github.com/go-logr/logr/funcr"
	"go.opentelemetry.io/otel"
)

// A malformed endpoint must never reach the exporter, which logs the raw value to stderr when it cannot
// parse it. A URL with embedded credentials would otherwise print them.
func TestStartNeverEchoesAMalformedEndpoint(t *testing.T) {
	restoreOTelGlobals(t)
	for _, endpoint := range []string{
		"https://collector:hunter2-secret@[::1",
		"https://collector:hunter2-secret@otel.example.com",
		"collector:hunter2-secret@otel.example.com",
		"ftp://otel.example.com",
	} {
		logged := captureOTelLog(t, func() {
			_, err := Start(context.Background(), Config{OTLPEndpoint: endpoint})
			if err == nil {
				t.Errorf("Start accepted %q", redactForTest(endpoint))
			} else if strings.Contains(err.Error(), "hunter2") {
				t.Errorf("error echoes the credential: %v", err)
			}
		})
		if strings.Contains(logged, "hunter2") {
			t.Fatalf("the OTel log echoes the credential: %q", logged)
		}
	}
}

func TestStartAcceptsAPlainHTTPSEndpoint(t *testing.T) {
	restoreOTelGlobals(t)
	runtime, err := Start(context.Background(), Config{OTLPEndpoint: "https://otel.example.com:4318"})
	if err != nil {
		t.Fatal(err)
	}
	_ = runtime.Shutdown(context.Background())
}

// Start replaces OTel's global providers and propagator; other tests in this package install their own and must not see these.
func restoreOTelGlobals(t *testing.T) {
	t.Helper()
	tracer, meter, logger, propagator := otel.GetTracerProvider(), otel.GetMeterProvider(), otel.GetLoggerProvider(), otel.GetTextMapPropagator()
	t.Cleanup(func() {
		otel.SetTracerProvider(tracer)
		otel.SetMeterProvider(meter)
		otel.SetLoggerProvider(logger)
		otel.SetTextMapPropagator(propagator)
	})
}

func redactForTest(endpoint string) string { return strings.ReplaceAll(endpoint, "hunter2", "***") }

// The exporters report a bad endpoint through OTel's global logger, which writes to stderr by default.
func captureOTelLog(t *testing.T, run func()) string {
	t.Helper()
	var mu sync.Mutex
	var output strings.Builder
	otel.SetLogger(funcr.New(func(prefix, args string) {
		mu.Lock()
		defer mu.Unlock()
		output.WriteString(prefix + " " + args + "\n")
	}, funcr.Options{Verbosity: 8}))
	t.Cleanup(func() { otel.SetLogger(funcr.New(func(string, string) {}, funcr.Options{})) })
	run()
	mu.Lock()
	defer mu.Unlock()
	return output.String()
}
