package postgres

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

func TestSFUWindowDrainFencesBindings(t *testing.T) {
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

	tenant, space, secondSpace := accountTenantIntegrationID(t), accountTenantIntegrationID(t), accountTenantIntegrationID(t)
	node := mediaplane.WindowNodePrefix + accountTenantIntegrationID(t).String()
	episode := accountTenantIntegrationID(t)

	type sqlExecutor interface {
		Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
	}
	mustExec := func(db sqlExecutor, query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	defer func() {
		cleanup, done := context.WithTimeout(context.Background(), 5*time.Second)
		defer done()
		for _, table := range []string{"episodes", "spaces", "tenants"} {
			column := "tenant_id"
			if table == "tenants" {
				column = "id"
			}
			if _, err := pool.Exec(cleanup, "delete from "+table+" where "+column+" = $1", tenant.Bytes()); err != nil {
				t.Errorf("remove fixture from %s: %v", table, err)
			}
		}
		if _, err := pool.Exec(cleanup, "delete from sfu_window_nodes where id = $1", node); err != nil {
			t.Errorf("remove window node: %v", err)
		}
	}()
	mustExec(pool, "insert into tenants(id, name) values ($1, 'Window fixture')", tenant.Bytes())
	for _, id := range [][16]byte{space.Bytes(), secondSpace.Bytes()} {
		mustExec(pool, "insert into spaces(id, tenant_id, name, slug, media_plane) values ($1, $2, 'Window', $1::uuid::text, $3)", id, tenant.Bytes(), mediaplane.ProviderChalkSFU.SettingName())
	}
	firewall := accountTenantIntegrationID(t).String()
	mustExec(pool, "insert into sfu_window_nodes(id, application_id, provider_firewall_id, provider_id, control_address, phase) values ($1, 'fence-test', $2, $3, '192.0.2.1', 'serving')",
		node, firewall, time.Now().UnixNano())
	wrongAccount, err := NewSFUWindowStore(pool, accountTenantIntegrationID(t).String())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := wrongAccount.Load(ctx, "fence-test", time.Minute); err == nil {
		t.Fatal("loaded live journal rows with a different provider firewall")
	}

	bindingSQL := `insert into episodes(id, tenant_id, space_id, status, config_snapshot)
		values ($1, $2, $3, 'active', jsonb_build_object('media_plane_binding', jsonb_build_object('provider', $5::text, 'node', $4::text)))`
	create, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer create.Rollback(context.Background())
	mustExec(create, bindingSQL, episode.Bytes(), tenant.Bytes(), space.Bytes(), node, mediaplane.ProviderChalkSFU.SettingName())

	drain, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer drain.Rollback(context.Background())
	mustExec(drain, "set local lock_timeout = '50ms'")
	drainSQL := "update sfu_window_nodes set phase = 'draining' where id = $1"
	var pgErr *pgconn.PgError
	if _, err := drain.Exec(ctx, drainSQL, node); !errors.As(err, &pgErr) || pgErr.Code != "55P03" {
		t.Fatalf("drain did not wait for a binding in flight: %v", err)
	}
	if err := drain.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if err := create.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	mustExec(pool, drainSQL, node)
	store, err := NewSFUWindowStore(pool, firewall)
	if err != nil {
		t.Fatal(err)
	}
	if unbound, err := store.Unbound(ctx, node); err != nil || unbound {
		t.Fatalf("draining node still binds a live Episode: unbound = %v, err = %v", unbound, err)
	}
	secondEpisode := accountTenantIntegrationID(t)
	if _, err := pool.Exec(ctx, bindingSQL, secondEpisode.Bytes(), tenant.Bytes(), secondSpace.Bytes(), node, mediaplane.ProviderChalkSFU.SettingName()); !errors.Is(mapSFUWindowBindingError(err), mediaplane.ErrPlacementRefused) {
		t.Fatalf("new Episode could bind a draining node: %v", err)
	}
	if _, err := pool.Exec(ctx, "update episodes set status = 'ending' where id = $1", episode.Bytes()); err != nil {
		t.Fatalf("drain changed the behavior of a live Episode: %v", err)
	}
}

// TestSFUWindowStoreRegistersAndRevokesTheNodesCaptureWorker: the worker beside a window node is registered in the
// same transaction that reserves the node, so it can claim from its first boot, and revoked in the one that marks the
// node deleted or forgets a refused create, so its certificate, which has days left, can never claim again.
func TestSFUWindowStoreRegistersAndRevokesTheNodesCaptureWorker(t *testing.T) {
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
	const environment = "window-capture-test"
	application := "window-capture-" + accountTenantIntegrationID(t).String()
	node, refused := mediaplane.WindowNodePrefix+accountTenantIntegrationID(t).String(), mediaplane.WindowNodePrefix+accountTenantIntegrationID(t).String()
	defer func() {
		cleanup, done := context.WithTimeout(context.Background(), 5*time.Second)
		defer done()
		if _, err := pool.Exec(cleanup, "delete from recording_colocated_capture_workers where environment = $1 and sfu_node = any($2)", environment, []string{node, refused}); err != nil {
			t.Errorf("remove workers: %v", err)
		}
		if _, err := pool.Exec(cleanup, "delete from sfu_window_nodes where application_id = $1", application); err != nil {
			t.Errorf("remove window nodes: %v", err)
		}
	}()
	store, err := NewSFUWindowStore(pool, accountTenantIntegrationID(t).String())
	if err != nil {
		t.Fatal(err)
	}
	// The controller whose capture CA settings were removed still revokes the workers it registered before.
	plain, store := store, store.WithCaptureWorkers(environment)
	worker := func(node string) (workerID, state string) {
		t.Helper()
		err := pool.QueryRow(ctx, "select worker_id::text, state from recording_colocated_capture_workers where environment = $1 and sfu_node = $2", environment, node).Scan(&workerID, &state)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", ""
		}
		if err != nil {
			t.Fatal(err)
		}
		return workerID, state
	}

	if err := store.Reserve(ctx, application, sfufleet.Node{ID: node}, 1); err != nil {
		t.Fatal(err)
	}
	if id, state := worker(node); id != workeridentity.ColocatedWorkerID(environment, node).String() || state != "active" {
		t.Fatalf("the reserved node's worker is %q %q, want its derived ID, active", id, state)
	}
	if err := store.Reserve(ctx, application, sfufleet.Node{ID: refused}, 1); err == nil {
		t.Fatal("reserved a node over the cap")
	}
	if id, _ := worker(refused); id != "" {
		t.Fatal("registered a worker for a node the cap refused")
	}

	if err := plain.Save(ctx, node, sfufleet.Starting, sfufleet.Node{ID: node, Phase: sfufleet.Deleted, ProviderID: time.Now().UnixNano()}); err != nil {
		t.Fatal(err)
	}
	if _, state := worker(node); state != "revoked" {
		t.Fatalf("a deleted node's worker is %q, want revoked", state)
	}

	// A create the provider refused leaves no node and no worker that could claim.
	if err := store.Reserve(ctx, application, sfufleet.Node{ID: refused}, 1); err != nil {
		t.Fatal(err)
	}
	if err := plain.ForgetIntent(ctx, refused); err != nil {
		t.Fatal(err)
	}
	if _, state := worker(refused); state != "revoked" {
		t.Fatalf("the worker of a node that was never created is %q, want revoked", state)
	}
}
