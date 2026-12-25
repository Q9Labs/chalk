package postgres

import (
	"context"
	"net"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// tripCounter counts database round trips: a write that follows something the server said starts a new one.
type tripCounter struct {
	mu     sync.Mutex
	asking bool
	trips  int
}

func (c *tripCounter) take() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	trips := c.trips
	c.trips = 0
	return trips
}

type countedConn struct {
	*net.TCPConn
	counter *tripCounter
}

func (c countedConn) Write(b []byte) (int, error) {
	c.counter.mu.Lock()
	if !c.counter.asking {
		c.counter.asking = true
		c.counter.trips++
	}
	c.counter.mu.Unlock()
	return c.TCPConn.Write(b)
}

func (c countedConn) Read(b []byte) (int, error) {
	n, err := c.TCPConn.Read(b)
	if n > 0 {
		c.counter.mu.Lock()
		c.counter.asking = false
		c.counter.mu.Unlock()
	}
	return n, err
}

type episodeReadFixture struct {
	ctx           context.Context
	pool          *pgxpool.Pool
	operator      *pgx.Conn
	repository    EpisodeLifecycleRepository
	trips         *tripCounter
	tenantID      utilities.ID
	spaceID       utilities.ID
	newestFirst   []utilities.ID
	episodesTable string
}

// newEpisodeReadFixture stores five Episodes in a private copy of the table, so a test can lock the table without
// stopping the tests that run beside it.
func newEpisodeReadFixture(t *testing.T, maxConns int32) episodeReadFixture {
	t.Helper()
	url := os.Getenv(config.DatabaseURL)
	if testing.Short() || url == "" {
		t.Skip("needs " + config.DatabaseURL)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	operator, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Skipf("postgres unavailable: %v", err)
	}
	schema := pgx.Identifier{"episode_read_" + strings.ReplaceAll(accountTenantIntegrationID(t).String(), "-", "")}.Sanitize()
	mustExec(t, operator, `create schema `+schema)
	t.Cleanup(func() {
		mustExec(t, operator, `drop schema `+schema+` cascade`)
		_ = operator.Close(context.Background())
	})
	mustExec(t, operator, `create table `+schema+`.episodes (like public.episodes including defaults including indexes)`)

	poolConfig, err := PoolConfig(config.DatabaseConfig{URL: url, MaxConns: maxConns})
	if err != nil {
		t.Fatal(err)
	}
	poolConfig.ConnConfig.RuntimeParams["search_path"] = schema + ",public"
	trips := &tripCounter{}
	poolConfig.ConnConfig.DialFunc = func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := (&net.Dialer{}).DialContext(ctx, network, address)
		if err != nil {
			return nil, err
		}
		tcp, ok := conn.(*net.TCPConn)
		if !ok {
			return conn, nil
		}
		return countedConn{tcp, trips}, nil
	}
	pool, err := pgxpool.NewWithConfig(ctx, poolConfig)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	fixture := episodeReadFixture{
		ctx: ctx, pool: pool, operator: operator, repository: NewEpisodeLifecycleRepository(pool), trips: trips,
		tenantID: accountTenantIntegrationID(t), spaceID: accountTenantIntegrationID(t), episodesTable: schema + ".episodes",
	}
	// The middle three share a creation time, so only the ID orders them.
	for _, age := range []string{"5 minutes", "3 minutes", "3 minutes", "3 minutes", "1 minute"} {
		id := accountTenantIntegrationID(t)
		mustExec(t, operator, `insert into `+fixture.episodesTable+`(id,tenant_id,space_id,status,metadata,config_snapshot,end_reason,started_at,created_at)
			values($1,$2,$3,'ended','{"title": "Stand-up"}','{"maximum_episode_duration_seconds":7200}','host_ended',now(),date_trunc('hour',now())-$4::interval)`,
			uuid(id), uuid(fixture.tenantID), uuid(fixture.spaceID), age)
	}
	rows, err := operator.Query(ctx, `select id from `+fixture.episodesTable+` order by created_at desc, id desc`)
	if err != nil {
		t.Fatal(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[[16]byte])
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		fixture.newestFirst = append(fixture.newestFirst, utilities.IDFromBytes(id))
	}
	return fixture
}

func (f episodeReadFixture) get(ctx context.Context) error {
	_, err := f.repository.GetEpisode(ctx, f.tenantID, f.spaceID, f.newestFirst[0])
	return err
}

func (f episodeReadFixture) list(ctx context.Context) error {
	page, err := pagination.NewPageRequest(2, nil)
	if err != nil {
		return err
	}
	_, err = f.repository.ListEpisodes(ctx, f.tenantID, f.spaceID, page)
	return err
}

func (f episodeReadFixture) lockTable(t *testing.T) (unlock func()) {
	t.Helper()
	mustExec(t, f.operator, `begin`)
	mustExec(t, f.operator, `lock table `+f.episodesTable+` in access exclusive mode`)
	return func() { mustExec(t, f.operator, `rollback`) }
}
