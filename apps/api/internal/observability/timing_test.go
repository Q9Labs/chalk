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
	"go.opentelemetry.io/otel/codes"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

// A query that finds no row is an answer, not a failure: its span stays unset and its log says not_found, while a real database
// error still marks the span as an error.
func TestLogOperationTreatsNoRowsAsNotFound(t *testing.T) {
	recorder := tracetest.NewSpanRecorder()
	previous := otel.GetTracerProvider()
	otel.SetTracerProvider(sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(recorder)))
	t.Cleanup(func() { otel.SetTracerProvider(previous) })

	cases := []struct {
		err     error
		outcome string
		status  codes.Code
	}{
		{nil, "ok", codes.Unset},
		{pgx.ErrNoRows, "not_found", codes.Unset},
		{fmt.Errorf("claim job: %w", pgx.ErrNoRows), "not_found", codes.Unset},
		{errors.New("connection refused"), "error", codes.Error},
	}
	for _, tc := range cases {
		var logs bytes.Buffer
		LogOperation(context.Background(), slog.New(slog.NewTextHandler(&logs, nil)), "db.query", "ClaimRecordingJob", time.Now(), tc.err)
		spans := recorder.Ended()
		span := spans[len(spans)-1]
		if span.Status().Code != tc.status {
			t.Errorf("%v: span status %v, want %v", tc.err, span.Status().Code, tc.status)
		}
		if got := len(span.Events()) > 0; got != (tc.status == codes.Error) {
			t.Errorf("%v: recorded error event %v", tc.err, got)
		}
		if !strings.Contains(logs.String(), "outcome="+tc.outcome) {
			t.Errorf("%v: log %q lacks outcome=%s", tc.err, logs.String(), tc.outcome)
		}
	}
}
