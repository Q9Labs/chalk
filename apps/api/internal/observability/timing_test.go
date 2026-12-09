package observability

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

// A query that finds no row is an answer, not a failure: its span stays unset and its log says not_found, while a real database
// error still marks the span as an error. Only an error or a slow query logs at INFO; a fast one logs at DEBUG, and every one keeps
// its span and its histogram point.
func TestLogOperationTreatsNoRowsAsNotFound(t *testing.T) {
	recorder := tracetest.NewSpanRecorder()
	reader := sdkmetric.NewManualReader()
	previousTracer, previousMeter := otel.GetTracerProvider(), otel.GetMeterProvider()
	otel.SetTracerProvider(sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(recorder)))
	otel.SetMeterProvider(sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader)))
	t.Cleanup(func() { otel.SetTracerProvider(previousTracer); otel.SetMeterProvider(previousMeter) })

	cases := []struct {
		err     error
		took    time.Duration
		outcome string
		status  codes.Code
		level   string
	}{
		{nil, 0, "ok", codes.Unset, "DEBUG"},
		{nil, slowOperationThreshold, "ok", codes.Unset, "INFO"},
		{pgx.ErrNoRows, 0, "not_found", codes.Unset, "DEBUG"},
		{fmt.Errorf("claim job: %w", pgx.ErrNoRows), 0, "not_found", codes.Unset, "DEBUG"},
		{errors.New("connection refused"), 0, "error", codes.Error, "INFO"},
	}
	for _, tc := range cases {
		var logs bytes.Buffer
		logger := slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
		LogOperation(context.Background(), logger, "db.query", "ClaimRecordingJob", time.Now().Add(-tc.took), tc.err)
		spans := recorder.Ended()
		span := spans[len(spans)-1]
		if span.Status().Code != tc.status {
			t.Errorf("%v: span status %v, want %v", tc.err, span.Status().Code, tc.status)
		}
		if got := len(span.Events()) > 0; got != (tc.status == codes.Error) {
			t.Errorf("%v: recorded error event %v", tc.err, got)
		}
		if !strings.Contains(logs.String(), "outcome="+tc.outcome) || !strings.Contains(logs.String(), "level="+tc.level) {
			t.Errorf("%v after %v: log %q lacks outcome=%s level=%s", tc.err, tc.took, logs.String(), tc.outcome, tc.level)
		}
	}

	counts := operationCounts(t, reader)
	if counts["ok"] != 2 || counts["not_found"] != 2 || counts["error"] != 1 {
		t.Fatalf("histogram counts by outcome = %v", counts)
	}
}

// At the production level a fast query stays out of the log, and a slow one or an error still reaches it.
func TestLogOperationAtInfoKeepsOnlyErrorsAndSlowQueries(t *testing.T) {
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	LogOperation(context.Background(), logger, "db.query", "LockRecordingCapturePlanHandle", time.Now(), nil)
	LogOperation(context.Background(), logger, "db.query", "GetLatestRecordingCapturePlan", time.Now(), pgx.ErrNoRows)
	LogOperation(context.Background(), logger, "db.query", "SlowQuery", time.Now().Add(-time.Second), nil)
	LogOperation(context.Background(), logger, "db.query", "FailedQuery", time.Now(), errors.New("connection refused"))
	got := logs.String()
	for _, name := range []string{"LockRecordingCapturePlanHandle", "GetLatestRecordingCapturePlan"} {
		if strings.Contains(got, name) {
			t.Errorf("fast %s reached the INFO log: %q", name, got)
		}
	}
	for _, name := range []string{"SlowQuery", "FailedQuery"} {
		if !strings.Contains(got, "name="+name) {
			t.Errorf("%s is missing from the INFO log: %q", name, got)
		}
	}
}

func operationCounts(t *testing.T, reader *sdkmetric.ManualReader) map[string]uint64 {
	t.Helper()
	var collected metricdata.ResourceMetrics
	if err := reader.Collect(context.Background(), &collected); err != nil {
		t.Fatal(err)
	}
	counts := map[string]uint64{}
	for _, scope := range collected.ScopeMetrics {
		for _, m := range scope.Metrics {
			histogram, ok := m.Data.(metricdata.Histogram[float64])
			if m.Name != "chalk.operation.duration" || !ok {
				continue
			}
			for _, point := range histogram.DataPoints {
				outcome, _ := point.Attributes.Value(attribute.Key("chalk.operation.outcome"))
				counts[outcome.AsString()] += point.Count
			}
		}
	}
	return counts
}
