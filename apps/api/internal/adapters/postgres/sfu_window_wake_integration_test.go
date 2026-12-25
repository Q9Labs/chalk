package postgres

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type fixedBinding struct{ binding mediaplane.Binding }

func (f fixedBinding) ResolveBinding(context.Context, tenants.Tenant, spaces.Space, mediaplane.ClientProviders, mediaplane.PlacementRequest) (*mediaplane.Binding, error) {
	return &f.binding, nil
}

// A new Episode bound to the Chalk SFU wakes the window controller when its transaction commits, and an Episode
// that rolls back does not.
func TestSFUEpisodeBindingWakesTheWindowController(t *testing.T) {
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
	listener, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close(context.Background())
	if _, err := listener.Exec(ctx, "listen "+pgx.Identifier{sfufleet.DemandChannel}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	tenant := accountTenantIntegrationID(t)
	if _, err := pool.Exec(ctx, "insert into tenants(id, name) values ($1, 'Window wake fixture')", tenant.Bytes()); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := pool.Exec(context.Background(), "delete from tenants where id = $1", tenant.Bytes()); err != nil {
			t.Errorf("remove tenant fixture: %v", err)
		}
	}()
	binding, err := mediaplane.NewBinding(mediaplane.ProviderChalkSFU, mediaplane.BindingSourceDeploymentDefault, "wake-test")
	if err != nil {
		t.Fatal(err)
	}
	repo := NewEpisodeLifecycleRepositoryWithMediaBinding(pool, fixedBinding{binding})
	bind := func(commit bool) {
		t.Helper()
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(context.Background())
		policies, err := lockNewEpisodePolicies(ctx, tx, tenant, utilities.ID{})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := repo.resolveEpisodeMediaBinding(ctx, sqlc.New(pool).WithTx(tx), tenant, policies, sqlc.Space{}, mediaplane.ClientProviders{}, utilities.ID{}); err != nil {
			t.Fatal(err)
		}
		if commit {
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
		}
	}
	// The controller package's test notifies the same channel with a payload; the API's notification has none.
	notified := func() bool {
		wait, stop := context.WithTimeout(ctx, time.Second)
		defer stop()
		for {
			notification, err := listener.WaitForNotification(wait)
			if err != nil || notification.Payload == "" {
				return err == nil
			}
		}
	}

	bind(false)
	if notified() {
		t.Fatal("a rolled-back Episode woke the controller")
	}
	bind(true)
	if !notified() {
		t.Fatal("a committed Chalk SFU Episode did not wake the controller")
	}
}
