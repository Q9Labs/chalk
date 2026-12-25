package postgres

import (
	"context"
	"net"
	"os"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

// roundTrips counts how often a pool's connections send Postgres something and wait for the answer.
type roundTrips struct {
	mu    sync.Mutex
	count int
}

type countedConn struct {
	net.Conn
	trips   *roundTrips
	waiting bool
}

func (c *countedConn) Write(b []byte) (int, error) {
	c.trips.mu.Lock()
	if !c.waiting {
		c.trips.count++
		c.waiting = true
	}
	c.trips.mu.Unlock()
	return c.Conn.Write(b)
}

func (c *countedConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	c.trips.mu.Lock()
	c.waiting = false
	c.trips.mu.Unlock()
	return n, err
}

// during returns the round trips that work makes.
func (r *roundTrips) during(work func()) int {
	r.mu.Lock()
	before := r.count
	r.mu.Unlock()
	work()
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.count - before
}

// countedPool opens a pool on the migrated test database that counts its round trips.
func countedPool(t *testing.T, configure func(*pgxpool.Config)) (*pgxpool.Pool, *roundTrips) {
	t.Helper()
	databaseURL := os.Getenv("CHALK_SYNC_OVERHAUL_TEST_DATABASE_URL")
	if testing.Short() || databaseURL == "" {
		t.Skip("requires a migrated test database")
	}
	config, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	trips := &roundTrips{}
	dial := config.ConnConfig.DialFunc
	config.ConnConfig.DialFunc = func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := dial(ctx, network, address)
		if err != nil {
			return nil, err
		}
		return &countedConn{Conn: conn, trips: trips}, nil
	}
	if configure != nil {
		configure(config)
	}
	pool, err := pgxpool.NewWithConfig(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool, trips
}
