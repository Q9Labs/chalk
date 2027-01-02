package postgres

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// A class refused for room records the region its refusal named, the one nearest the caller (fra1 for a Saudi
// caller), and the window controller reads it back in that region. A row an earlier API wrote, with no region, reads
// as the home region. A window node records the region the controller opened it in, and the API's routes carry it.
func TestSFUWindowRegionsRoundTripThroughTheDatabase(t *testing.T) {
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
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	tenant := accountTenantIntegrationID(t)
	saudi, legacy := newTestID(t), newTestID(t)
	application := "window-regions-" + tenant.String()
	exec("insert into tenants(id, name) values ($1, 'Window regions fixture')", tenant.Bytes())
	defer func() {
		cleanup, done := context.WithTimeout(context.Background(), 5*time.Second)
		defer done()
		for _, sql := range []string{"delete from sfu_pending_demand where tenant_id = $1", "delete from spaces where tenant_id = $1", "delete from tenants where id = $1"} {
			if _, err := pool.Exec(cleanup, sql, tenant.Bytes()); err != nil {
				t.Errorf("remove fixture: %v", err)
			}
		}
		if _, err := pool.Exec(cleanup, "delete from sfu_window_nodes where application_id = $1", application); err != nil {
			t.Errorf("remove window nodes: %v", err)
		}
	}()
	for _, id := range []utilities.ID{saudi, legacy} {
		exec("insert into spaces(id, name, tenant_id, slug, media_plane) values ($1, 'Window regions', $2, $3, $4)",
			id.Bytes(), tenant.Bytes(), "window-regions-"+id.String(), string(mediaplane.ProviderChalkSFU))
	}

	refusal := mediaplane.Placement{Reason: mediaplane.PlacementOverflowNoRoom, Region: "fra1"}.Refusal()
	repo := NewEpisodeLifecycleRepositoryWithMediaBinding(pool, fixedBinding{})
	if err := repo.withRefusedSFUDemand(mediaplane.WithCallerCountry(ctx, "SA"), tenant, saudi, refusal); err != refusal {
		t.Fatalf("the refusal came back as %v", err)
	}
	// An API from before regions records no region.
	exec(`insert into sfu_pending_demand (tenant_id, space_id, expected_size, first_waiting_at, last_seen_at)
		values ($1, $2, 4, clock_timestamp(), clock_timestamp())`, tenant.Bytes(), legacy.Bytes())

	store, err := NewSFUWindowStore(pool, accountTenantIntegrationID(t).String())
	if err != nil {
		t.Fatal(err)
	}
	node, home := mediaplane.WindowNodePrefix+accountTenantIntegrationID(t).String(), mediaplane.WindowNodePrefix+accountTenantIntegrationID(t).String()
	if err := store.Reserve(ctx, application, sfufleet.Node{ID: node, Region: "fra1"}, 2); err != nil {
		t.Fatal(err)
	}
	if err := store.Reserve(ctx, application, sfufleet.Node{ID: home}, 2); err != nil {
		t.Fatal(err)
	}
	snapshot, err := store.Load(ctx, application, sfufleet.Lookahead)
	if err != nil {
		t.Fatal(err)
	}
	regions := map[string]int{}
	for _, class := range snapshot.Demand.Pending {
		regions[class.Region]++
	}
	// Other tests may leave pending rows of their own, so count only this fixture's two.
	var fra1, unnamed int
	if err := pool.QueryRow(ctx, `select count(*) filter (where region = 'fra1'), count(*) filter (where region = '')
		from sfu_pending_demand where tenant_id = $1`, tenant.Bytes()).Scan(&fra1, &unnamed); err != nil {
		t.Fatal(err)
	}
	if fra1 != 1 || unnamed != 1 || regions["fra1"] < 1 || regions[""] < 1 {
		t.Fatalf("pending rows fra1=%d home=%d, loaded by region %v: want the Saudi class in fra1 and the legacy one at home", fra1, unnamed, regions)
	}
	nodeRegions := map[string]string{}
	for _, loaded := range snapshot.Nodes {
		nodeRegions[loaded.ID] = loaded.Region
	}
	if nodeRegions[node] != "fra1" || nodeRegions[home] != "" {
		t.Fatalf("journal regions %v: want the fra1 node in fra1 and the other in none", nodeRegions)
	}
	exec("update sfu_window_nodes set provider_id = 4242, control_address = '192.0.2.44/32', phase = 'serving' where id = $1", node)
	routes, err := ListSFUWindowRoutes(ctx, store.queries, application)
	if err != nil || len(routes) != 1 || routes[0].Region != "fra1" {
		t.Fatalf("routes %+v, %v: want the serving fra1 node routed with its region", routes, err)
	}
}
