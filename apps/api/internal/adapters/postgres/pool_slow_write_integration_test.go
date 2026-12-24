package postgres

import (
	"context"
	"net"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/config"
)

// slowWriter returns late from a write whose answer is already on its way back, as on a host whose CPU is busy.
type slowWriter struct {
	*net.TCPConn
	slow *atomic.Bool
}

func (c slowWriter) Write(b []byte) (int, error) {
	n, err := c.TCPConn.Write(b)
	if c.slow.Load() {
		time.Sleep(60 * time.Millisecond)
	}
	return n, err
}

// After a write of more than 15 ms pgx leaves a read open on the idle connection. The look at a connection before a
// request may not wait for that read: it ends only when the server speaks, so the request would hang past every
// time limit and keep its connection.
func TestPoolNeverWaitsForAConnectionWithAReadLeftOpen(t *testing.T) {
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
	var slow atomic.Bool
	poolConfig.ConnConfig.DialFunc = func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := (&net.Dialer{}).DialContext(ctx, network, address)
		if err != nil {
			return nil, err
		}
		tcp, ok := conn.(*net.TCPConn)
		if !ok {
			return conn, nil
		}
		return slowWriter{tcp, &slow}, nil
	}
	pool, err := pgxpool.NewWithConfig(ctx, poolConfig)
	if err != nil {
		t.Fatal(err)
	}

	// A request that hangs ignores its context, so the test waits for it beside it. Closing the pool would hang too.
	ask := func(what string) uint32 {
		t.Helper()
		type answer struct {
			pid uint32
			err error
		}
		answered := make(chan answer, 1)
		go func() {
			ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
			defer cancel()
			var a answer
			a.err = pool.QueryRow(ctx, "select pg_backend_pid()").Scan(&a.pid)
			answered <- a
		}()
		select {
		case a := <-answered:
			if a.err != nil {
				t.Fatalf("%s: %v", what, a.err)
			}
			return a.pid
		case <-time.After(5 * time.Second):
			t.Fatalf("%s: a request with a limit of 2 s still waits after 5 s, and %d of %d connections are in use", what, pool.Stat().AcquiredConns(), pool.Stat().MaxConns())
			return 0
		}
	}

	ask("the first request, which also prepares the statement")
	for range 5 {
		slow.Store(true)
		pid := ask("a request with a slow write")
		slow.Store(false)
		if next := ask("the request after a slow write"); next != pid {
			t.Fatalf("the pool dropped the healthy connection %d", pid)
		}

		slow.Store(true)
		pid = ask("a request with a slow write")
		slow.Store(false)
		if _, err := operator.Exec(ctx, "select pg_terminate_backend($1, 5000)", pid); err != nil {
			t.Fatal(err)
		}
		if next := ask("the request after a slow write and an ended connection"); next == pid {
			t.Fatalf("the pool still uses the ended connection %d", pid)
		}
	}
	pool.Close()
}
