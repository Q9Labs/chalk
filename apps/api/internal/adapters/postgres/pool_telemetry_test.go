package postgres

import (
	"context"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"go.opentelemetry.io/otel"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

func TestPoolConfigEndsIdleTransactionsAndNamesTheApplication(t *testing.T) {
	poolConfig, err := PoolConfig(config.DatabaseConfig{URL: "postgres://chalk@127.0.0.1/chalk", MaxConns: 4})
	if err != nil {
		t.Fatal(err)
	}
	params := poolConfig.ConnConfig.RuntimeParams
	if params["idle_in_transaction_session_timeout"] != "60s" || params["application_name"] != "chalk-api" {
		t.Fatalf("runtime params = %v", params)
	}

	poolConfig, err = PoolConfig(config.DatabaseConfig{
		URL:      "postgres://chalk@127.0.0.1/chalk?idle_in_transaction_session_timeout=5s&application_name=operator",
		MaxConns: 4,
	})
	if err != nil {
		t.Fatal(err)
	}
	params = poolConfig.ConnConfig.RuntimeParams
	if params["idle_in_transaction_session_timeout"] != "5s" || params["application_name"] != "operator" {
		t.Fatalf("URL settings were overridden: %v", params)
	}
}

func TestPoolMetricsReportSizeAndWaits(t *testing.T) {
	reader := sdkmetric.NewManualReader()
	provider := sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader))
	t.Cleanup(func() { _ = provider.Shutdown(context.Background()) })
	global := otel.GetMeterProvider()

	poolConfig, err := PoolConfig(config.DatabaseConfig{URL: "postgres://chalk@127.0.0.1:1/chalk", MaxConns: 7})
	if err != nil {
		t.Fatal(err)
	}
	pool, err := pgxpool.NewWithConfig(context.Background(), poolConfig)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	registerPoolMetrics(pool, provider)
	// Setting the global provider binds every instrument made through it for the rest of the process, which broke
	// the admission outcome proof in this package. The pool must report through the provider it is given.
	if otel.GetMeterProvider() != global {
		t.Fatal("registering pool metrics replaced the global meter provider")
	}

	var collected metricdata.ResourceMetrics
	if err := reader.Collect(context.Background(), &collected); err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, scope := range collected.ScopeMetrics {
		for _, m := range scope.Metrics {
			seen[m.Name] = true
			if gauge, ok := m.Data.(metricdata.Gauge[int64]); ok && m.Name == "chalk.api.postgres.pool.max_connections" {
				if len(gauge.DataPoints) != 1 || gauge.DataPoints[0].Value != 7 {
					t.Fatalf("max connections = %+v, want 7", gauge.DataPoints)
				}
			}
		}
	}
	for _, name := range []string{
		"chalk.api.postgres.pool.connections",
		"chalk.api.postgres.pool.max_connections",
		"chalk.api.postgres.pool.acquire.waits",
		"chalk.api.postgres.pool.acquire.wait_time",
		"chalk.api.postgres.pool.acquire.canceled",
	} {
		if !seen[name] {
			t.Fatalf("metric %s not reported; saw %v", name, seen)
		}
	}
}
