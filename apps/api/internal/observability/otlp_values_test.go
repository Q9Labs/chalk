package observability

import (
	"context"
	"io"
	"log/slog"
	"sync"
	"testing"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	sdklog "go.opentelemetry.io/otel/sdk/log"
)

type exportedLogs struct {
	mu      sync.Mutex
	records []sdklog.Record
}

func (e *exportedLogs) Export(_ context.Context, records []sdklog.Record) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, record := range records {
		e.records = append(e.records, record.Clone())
	}
	return nil
}

func (e *exportedLogs) Shutdown(context.Context) error   { return nil }
func (e *exportedLogs) ForceFlush(context.Context) error { return nil }

// attributes returns the attributes of the one exported record with this body.
func (e *exportedLogs) attributes(t *testing.T, body string) map[string]attribute.Value {
	t.Helper()
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, record := range e.records {
		if record.Body().AsString() != body {
			continue
		}
		attributes := map[string]attribute.Value{}
		record.WalkAttributes(func(kv attribute.KeyValue) bool {
			attributes[string(kv.Key)] = kv.Value
			return true
		})
		return attributes
	}
	t.Fatalf("no exported record %q", body)
	return nil
}

// Recovery rows in the log store read `unhandled: (recordingpipeline.JobState) terminal_failure`
// because the OTLP bridge has no case for a named type. The JSON handler hid it.
func TestOTLPLogsCarryThePlainValueOfANamedType(t *testing.T) {
	exporter := &exportedLogs{}
	previous := otel.GetLoggerProvider()
	otel.SetLoggerProvider(sdklog.NewLoggerProvider(sdklog.WithProcessor(sdklog.NewSimpleProcessor(exporter))))
	t.Cleanup(func() { otel.SetLoggerProvider(previous) })

	type jobKind string
	type jobState string
	type attemptCount int32
	type generation uint64
	type retryable bool
	type share float32
	logger := New(Config{OTLPEndpoint: "https://otlp.invalid", Service: "chalk-api"}, io.Discard).Logger().
		With("pool", jobKind("render"))
	logger.Info("named values",
		"kind", jobKind("capture"), "state", jobState("terminal_failure"),
		"attempt_count", attemptCount(3), "fencing_generation", generation(7),
		"retryable", retryable(true), "loss_share", share(0.5),
		slog.Group("job", "state", jobState("leased")),
		"plain", "unchanged", "count", 2,
	)

	attributes := exporter.attributes(t, "named values")
	for key, want := range map[string]string{"kind": "capture", "state": "terminal_failure", "pool": "render", "plain": "unchanged"} {
		got := attributes[key]
		if got.Type() != attribute.STRING || got.AsString() != want {
			t.Errorf("%s = %s, want the string %q", key, got, want)
		}
	}
	for key, want := range map[string]int64{"attempt_count": 3, "fencing_generation": 7, "count": 2} {
		if got := attributes[key]; got.Type() != attribute.INT64 || got.AsInt64() != want {
			t.Errorf("%s = %s, want the integer %d", key, got, want)
		}
	}
	if got := attributes["retryable"]; got.Type() != attribute.BOOL || !got.AsBool() {
		t.Errorf("retryable = %s, want true", got)
	}
	if got := attributes["loss_share"]; got.Type() != attribute.FLOAT64 || got.AsFloat64() != 0.5 {
		t.Errorf("loss_share = %s, want 0.5", got)
	}
	group := attributes["job"]
	if group.Type() != attribute.MAP || len(group.AsMap()) != 1 {
		t.Fatalf("job = %s, want a map with one entry", group)
	}
	if nested := group.AsMap()[0]; nested.Key != attribute.Key("state") || nested.Value.Type() != attribute.STRING || nested.Value.AsString() != "leased" {
		t.Errorf("job.state = %s, want the string \"leased\"", nested.Value)
	}
}
