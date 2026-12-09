package observability

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"time"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/trace"
)

// The tracer and meter are read from the global providers on each call, so providers set after the first call are still used.
const operationTracerName = "github.com/q9labs/chalk/apps/api/internal/observability/operations"

// slowOperationThreshold is where an operation that succeeded becomes worth a log line of its own.
const slowOperationThreshold = 50 * time.Millisecond

// LogOperation records one operation (today, every Postgres query) as a span and a duration histogram point, and logs it.
// A fast operation that succeeded or found no row logs at DEBUG: the recorder's capture-plan wait alone runs three such
// queries every 100 ms, so at INFO they were nine in ten of the API's log lines. Its span and histogram still count it, and
// every error or slow operation still logs at INFO.
func LogOperation(ctx context.Context, logger *slog.Logger, event string, name string, startedAt time.Time, err error) {
	finishedAt := time.Now()
	duration := finishedAt.Sub(startedAt)
	_, span := otel.GetTracerProvider().Tracer(operationTracerName).Start(ctx, event+" "+name,
		trace.WithSpanKind(trace.SpanKindClient),
		trace.WithTimestamp(startedAt),
	)
	span.SetAttributes(
		attribute.String("chalk.operation.event", event),
		attribute.String("db.operation.name", name),
		attribute.Float64("chalk.operation.duration_ms", milliseconds(duration)),
	)
	outcome := operationOutcome(err)
	span.SetAttributes(attribute.String("chalk.operation.outcome", outcome))
	if outcome == "error" {
		span.RecordError(err)
		span.SetStatus(codes.Error, "operation failed")
	}
	span.End(trace.WithTimestamp(finishedAt))
	recordOperationDuration(ctx, event, name, outcome, duration)

	if logger == nil {
		return
	}

	attrs := []any{
		"event", event,
		"name", name,
		"duration_ms", milliseconds(duration),
		"outcome", outcome,
	}
	level := slog.LevelDebug
	if outcome == "error" {
		attrs = append(attrs, "error", err.Error())
		level = slog.LevelInfo
	}
	if duration >= slowOperationThreshold {
		level = slog.LevelInfo
	}
	logger.Log(ctx, level, "operation", attrs...)
}

// recordOperationDuration keeps the count and latency of every operation, including the ones that no longer log.
func recordOperationDuration(ctx context.Context, event string, name string, outcome string, duration time.Duration) {
	histogram, err := otel.GetMeterProvider().Meter(operationTracerName).Float64Histogram("chalk.operation.duration",
		metric.WithUnit("ms"), metric.WithDescription("Duration of each API operation, such as a Postgres query, by event, name and outcome."))
	if err != nil {
		otel.Handle(err)
		return
	}
	histogram.Record(ctx, milliseconds(duration), metric.WithAttributes(
		attribute.String("chalk.operation.event", event),
		attribute.String("db.operation.name", name),
		attribute.String("chalk.operation.outcome", outcome),
	))
}

// operationOutcome names how an operation ended. A query that found no row answered the question it was asked (a poll with
// nothing to claim, a lookup that misses), so it is not_found, not an error span; pgx's ErrNoRows wraps sql.ErrNoRows.
func operationOutcome(err error) string {
	switch {
	case err == nil:
		return "ok"
	case errors.Is(err, sql.ErrNoRows):
		return "not_found"
	default:
		return "error"
	}
}

func milliseconds(duration time.Duration) float64 {
	return float64(duration.Microseconds()) / 1000
}
