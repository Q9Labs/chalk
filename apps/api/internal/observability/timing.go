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
	"go.opentelemetry.io/otel/trace"
)

// The tracer is read from the global provider on each call, so a provider set after the first call is still used.
const operationTracerName = "github.com/q9labs/chalk/apps/api/internal/observability/operations"

func LogOperation(ctx context.Context, logger *slog.Logger, event string, name string, startedAt time.Time, err error) {
	finishedAt := time.Now()
	_, span := otel.GetTracerProvider().Tracer(operationTracerName).Start(ctx, event+" "+name,
		trace.WithSpanKind(trace.SpanKindClient),
		trace.WithTimestamp(startedAt),
	)
	span.SetAttributes(
		attribute.String("chalk.operation.event", event),
		attribute.String("db.operation.name", name),
		attribute.Float64("chalk.operation.duration_ms", milliseconds(finishedAt.Sub(startedAt))),
	)
	outcome := operationOutcome(err)
	span.SetAttributes(attribute.String("chalk.operation.outcome", outcome))
	if outcome == "error" {
		span.RecordError(err)
		span.SetStatus(codes.Error, "operation failed")
	}
	span.End(trace.WithTimestamp(finishedAt))

	if logger == nil {
		return
	}

	attrs := []any{
		"event", event,
		"name", name,
		"duration_ms", milliseconds(finishedAt.Sub(startedAt)),
	}
	attrs = append(attrs, "outcome", outcome)
	if outcome == "error" {
		attrs = append(attrs, "error", err.Error())
	}

	logger.InfoContext(ctx, "operation", attrs...)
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
