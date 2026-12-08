package postgres

import (
	"context"
	"log/slog"

	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

const poolInstrumentationScope = "github.com/q9labs/chalk/apps/api/internal/adapters/postgres"

// registerPoolMetrics reports how full the pool is and how long requests waited for a connection. A request
// waits only when every connection is busy, so a rising wait time means the pool, not Postgres, is the bottleneck.
// It takes the provider rather than reading the global one at each call, so a test can read these metrics without
// replacing the process-wide provider that other packages' instruments are bound to.
func registerPoolMetrics(pool *pgxpool.Pool, provider metric.MeterProvider) {
	meter := provider.Meter(poolInstrumentationScope)
	connections, errConnections := meter.Int64ObservableGauge("chalk.api.postgres.pool.connections",
		metric.WithDescription("Pool connections by state"), metric.WithUnit("{connection}"))
	maxConnections, errMax := meter.Int64ObservableGauge("chalk.api.postgres.pool.max_connections",
		metric.WithDescription("Configured pool size"), metric.WithUnit("{connection}"))
	waits, errWaits := meter.Int64ObservableCounter("chalk.api.postgres.pool.acquire.waits",
		metric.WithDescription("Acquires that found no idle connection and had to wait"), metric.WithUnit("{acquire}"))
	waitTime, errWaitTime := meter.Float64ObservableCounter("chalk.api.postgres.pool.acquire.wait_time",
		metric.WithDescription("Total time acquires spent waiting for a connection"), metric.WithUnit("s"))
	canceled, errCanceled := meter.Int64ObservableCounter("chalk.api.postgres.pool.acquire.canceled",
		metric.WithDescription("Acquires whose context ended before a connection was free"), metric.WithUnit("{acquire}"))
	for _, err := range []error{errConnections, errMax, errWaits, errWaitTime, errCanceled} {
		if err != nil {
			slog.Warn("postgres pool metrics unavailable", "event", "postgres.pool_metrics_unavailable", "error", err.Error())
			return
		}
	}
	state := func(name string) metric.ObserveOption {
		return metric.WithAttributes(attribute.String("state", name))
	}
	_, err := meter.RegisterCallback(func(_ context.Context, observer metric.Observer) error {
		stat := pool.Stat()
		observer.ObserveInt64(connections, int64(stat.AcquiredConns()), state("acquired"))
		observer.ObserveInt64(connections, int64(stat.IdleConns()), state("idle"))
		observer.ObserveInt64(connections, int64(stat.ConstructingConns()), state("constructing"))
		observer.ObserveInt64(maxConnections, int64(stat.MaxConns()))
		observer.ObserveInt64(waits, stat.EmptyAcquireCount())
		observer.ObserveFloat64(waitTime, stat.EmptyAcquireWaitTime().Seconds())
		observer.ObserveInt64(canceled, stat.CanceledAcquireCount())
		return nil
	}, connections, maxConnections, waits, waitTime, canceled)
	if err != nil {
		slog.Warn("postgres pool metrics unavailable", "event", "postgres.pool_metrics_unavailable", "error", err.Error())
	}
}
