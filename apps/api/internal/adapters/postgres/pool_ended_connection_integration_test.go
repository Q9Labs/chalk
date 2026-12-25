package postgres

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/config"
)

// The database host ends idle API connections when it runs short of memory. No request may be handed one: each
// ended connection failed one recorder check in production, and the recorder left its class for it.
func TestPoolSkipsAConnectionTheServerEnded(t *testing.T) {
	url := os.Getenv("CHALK_SYNC_OVERHAUL_TEST_DATABASE_URL")
	if testing.Short() || url == "" {
		t.Skip("needs CHALK_SYNC_OVERHAUL_TEST_DATABASE_URL")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	operator, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = operator.Close(context.Background()) }()
	poolConfig, err := PoolConfig(config.DatabaseConfig{URL: url, MaxConns: 1})
	if err != nil {
		t.Fatal(err)
	}
	pool, err := pgxpool.NewWithConfig(ctx, poolConfig)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	for round := range 50 {
		var pid uint32
		if err := pool.QueryRow(ctx, "select pg_backend_pid()").Scan(&pid); err != nil {
			t.Fatalf("round %d: %v", round, err)
		}
		released := time.Now()
		if _, err := operator.Exec(ctx, "select pg_terminate_backend($1, 5000)", pid); err != nil {
			t.Fatal(err)
		}
		var next uint32
		if err := pool.QueryRow(ctx, "select pg_backend_pid()").Scan(&next); err != nil {
			t.Fatalf("round %d: the request after an ended connection failed: %v", round, err)
		}
		if next == pid {
			t.Fatalf("round %d: the pool still uses the ended connection %d", round, pid)
		}
		// pgx pings a connection idle for over a second by itself, which would hide a missing check.
		if idle := time.Since(released); idle > time.Second {
			t.Fatalf("round %d took %v, too slow to prove the check", round, idle)
		}
	}
}
