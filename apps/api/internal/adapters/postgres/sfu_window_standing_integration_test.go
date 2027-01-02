package postgres

import (
	"context"
	"net/netip"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

// A standing node is journaled with its region, routed with it, capped apart from demand nodes and kept out of the
// demand node-hour budget.
func TestSFUWindowStandingNodesKeepTheirRegionCapAndBudget(t *testing.T) {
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
	defer pool.Close()
	if err := pool.Ping(ctx); err != nil {
		t.Skipf("postgres unavailable: %v", err)
	}
	application := "window-standing-" + accountTenantIntegrationID(t).String()
	defer func() {
		cleanup, done := context.WithTimeout(context.Background(), 5*time.Second)
		defer done()
		if _, err := pool.Exec(cleanup, "delete from sfu_window_nodes where application_id = $1", application); err != nil {
			t.Errorf("remove window nodes: %v", err)
		}
	}()
	store, err := NewSFUWindowStore(pool, accountTenantIntegrationID(t).String())
	if err != nil {
		t.Fatal(err)
	}
	newID := func() string { return mediaplane.WindowNodePrefix + accountTenantIntegrationID(t).String() }
	demand, standing, second := newID(), newID(), newID()

	if err := store.Reserve(ctx, application, sfufleet.Node{ID: demand}, 1); err != nil {
		t.Fatal(err)
	}
	// The demand fleet is at its cap of one, and a standing node still reserves under its own.
	if err := store.Reserve(ctx, application, sfufleet.Node{ID: standing, Region: "fra1", Standing: true}, 1); err != nil {
		t.Fatalf("a full demand fleet blocked a standing node: %v", err)
	}
	if err := store.Reserve(ctx, application, sfufleet.Node{ID: second, Region: "fra1", Standing: true}, 1); err == nil {
		t.Fatal("reserved a standing node over the standing cap")
	}
	if _, err := pool.Exec(ctx, "insert into sfu_window_nodes (id, application_id, provider_firewall_id, standing) values ($1, $2, gen_random_uuid(), true)", newID(), application); err == nil {
		t.Fatal("journaled a standing node without a region")
	}

	address := netip.MustParseAddr("192.0.2.40")
	for id, provider := range map[string]int64{demand: time.Now().UnixNano(), standing: time.Now().UnixNano() + 1} {
		if err := store.Save(ctx, id, sfufleet.Starting, sfufleet.Node{ID: id, ProviderID: provider, Address: address, Phase: sfufleet.Serving}); err != nil {
			t.Fatal(err)
		}
		address = address.Next()
	}
	snapshot, err := store.Load(ctx, application, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]sfufleet.Node{}
	for _, node := range snapshot.Nodes {
		found[node.ID] = node
	}
	if node := found[standing]; !node.Standing || node.Region != "fra1" || found[demand].Standing || found[demand].Region != "" {
		t.Fatalf("journal read standing=%+v demand=%+v", node, found[demand])
	}
	routes, err := ListSFUWindowRoutes(ctx, sqlc.New(pool), application)
	if err != nil {
		t.Fatal(err)
	}
	for _, route := range routes {
		if route.ID == standing && (!route.Standing || route.Region != "fra1" || !route.Accepting) {
			t.Fatalf("standing route %+v", route)
		}
	}

	// Only the demand node is charged to the budget: an hour old each, one hour of demand node time.
	if _, err := pool.Exec(ctx, "update sfu_window_nodes set created_at = clock_timestamp() - interval '1 hour' where application_id = $1", application); err != nil {
		t.Fatal(err)
	}
	snapshot, err = store.Load(ctx, application, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.NodeTime < 59*time.Minute || snapshot.NodeTime > 61*time.Minute {
		t.Fatalf("node time %s, want about one hour of the demand node alone", snapshot.NodeTime)
	}
}
