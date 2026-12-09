package postgres

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

// The window planner leaves a draining node's classes out of the load it plans for, so live demand carries the node and
// boot each class is bound to.
func TestSFUWindowLiveDemandSplitsSlotsByBoundNode(t *testing.T) {
	demand := buildSFUWindowDemand(time.Now(), time.Hour, 4, []sqlc.ListSFULiveDemandRow{
		{Node: "standing-a", NodeIncarnation: "boot-1", Participants: 2}, {Node: "standing-a", NodeIncarnation: "boot-1", Participants: 5},
		{Node: "standing-a", NodeIncarnation: "boot-2", Participants: 9}, {Participants: 1},
	}, nil)
	a1, a2 := sfufleet.NodeBoot{Node: "standing-a", Incarnation: "boot-1"}, sfufleet.NodeBoot{Node: "standing-a", Incarnation: "boot-2"}
	if demand.LiveSlots != 8 || demand.LiveSlotsByNode[a1] != 3 || demand.LiveSlotsByNode[a2] != 4 || demand.LiveSlotsByNode[sfufleet.NodeBoot{}] != 1 {
		t.Fatalf("live demand = %d by node boot %v; want 8 split a/boot-1:3 a/boot-2:4 unbound:1", demand.LiveSlots, demand.LiveSlotsByNode)
	}
}

// A burst of classes starting together is read from the same live rows, by start time.
func TestSFUWindowLiveDemandCountsStartsInTheLastMinute(t *testing.T) {
	now := time.Now()
	started := func(ago time.Duration) sqlc.ListSFULiveDemandRow {
		return sqlc.ListSFULiveDemandRow{StartedAt: timestamptzValue(now.Add(-ago)), Participants: 1}
	}
	demand := buildSFUWindowDemand(now, time.Hour, 4, []sqlc.ListSFULiveDemandRow{
		started(5 * time.Second), started(59 * time.Second), started(time.Minute), started(time.Hour), {Participants: 1},
	}, nil)
	if demand.RecentStarts != 2 {
		t.Fatalf("recent starts = %d, want the two within the last minute", demand.RecentStarts)
	}
}

func TestSFULiveDemandReadsTheBoundNode(t *testing.T) {
	if testing.Short() {
		t.Skip("postgres integration")
	}
	databaseURL := os.Getenv(config.DatabaseURL)
	if databaseURL == "" {
		databaseURL = config.DefaultDatabaseURL
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close) // registered first so it runs after the fixture cleanup below
	if err := pool.Ping(ctx); err != nil {
		t.Skipf("postgres unavailable: %v", err)
	}
	tenant, space, episode := accountTenantIntegrationID(t), accountTenantIntegrationID(t), accountTenantIntegrationID(t)
	fingerprint := "live-demand-" + tenant.String()
	provider := mediaplane.ProviderChalkSFU.SettingName()
	t.Cleanup(func() {
		cleanup, done := context.WithTimeout(context.Background(), 5*time.Second)
		defer done()
		for _, statement := range []string{"delete from episodes where tenant_id = $1", "delete from spaces where tenant_id = $1", "delete from tenants where id = $1"} {
			if _, err := pool.Exec(cleanup, statement, tenant.Bytes()); err != nil {
				t.Errorf("%s: %v", statement, err)
			}
		}
	})
	for _, statement := range []struct {
		query string
		args  []any
	}{
		{"insert into tenants(id, name) values ($1, 'Live demand fixture')", []any{tenant.Bytes()}},
		{"insert into spaces(id, tenant_id, name, slug, media_plane) values ($1, $2, 'Live demand', $1::uuid::text, $3)", []any{space.Bytes(), tenant.Bytes(), provider}},
		{`insert into episodes(id, tenant_id, space_id, status, config_snapshot) values ($1, $2, $3, 'active',
			jsonb_build_object('media_plane_binding', jsonb_build_object('provider', $4::text, 'adapter_fingerprint', $5::text, 'node', 'standing-a', 'node_incarnation', 'boot-1')))`,
			[]any{episode.Bytes(), tenant.Bytes(), space.Bytes(), provider, fingerprint}},
	} {
		if _, err := pool.Exec(ctx, statement.query, statement.args...); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := sqlc.New(pool).ListSFULiveDemand(ctx, sqlc.ListSFULiveDemandParams{Provider: provider, Fingerprint: fingerprint})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0].Node != "standing-a" || rows[0].NodeIncarnation != "boot-1" {
		t.Fatalf("live demand rows = %+v; want one bound to standing-a boot-1", rows)
	}
}
