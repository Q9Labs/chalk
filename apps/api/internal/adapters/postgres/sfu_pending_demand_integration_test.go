package postgres

import (
	"context"
	"errors"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// A booking wakes the window controller, and an Episode the Chalk SFU refuses for room becomes one pending row for its
// Space, sized by its booking, that the controller reads for two minutes. Any other error records nothing.
func TestRefusedEpisodeBecomesPendingWindowDemand(t *testing.T) {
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
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	tenant := accountTenantIntegrationID(t)
	space, other := newTestID(t), newTestID(t)
	exec("insert into tenants(id, name) values ($1, 'Pending demand fixture')", tenant.Bytes())
	defer func() {
		for _, sql := range []string{"delete from scheduled_episodes where tenant_id = $1", "delete from spaces where tenant_id = $1", "delete from tenants where id = $1"} {
			if _, err := pool.Exec(context.Background(), sql, tenant.Bytes()); err != nil {
				t.Errorf("remove fixture: %v", err)
			}
		}
	}()
	for _, id := range []utilities.ID{space, other} {
		exec("insert into spaces(id, name, tenant_id, slug, media_plane) values ($1, 'Pending demand', $2, $3, $4)",
			id.Bytes(), tenant.Bytes(), "pending-demand-"+id.String(), string(mediaplane.ProviderChalkSFU))
	}
	now := time.Now().UTC()
	exec(`insert into scheduled_episodes(tenant_id, space_id, id, starts_at, expected_ends_at, expected_participants)
		values ($1, $2, $3, $4, $5, to_jsonb($6::text[]))`,
		tenant.Bytes(), space.Bytes(), newTestID(t).Bytes(), now.Add(5*time.Minute), now.Add(time.Hour), slices.Repeat([]string{"participant"}, 9))
	if !notified() {
		t.Fatal("a new booking did not wake the controller")
	}

	repo := NewEpisodeLifecycleRepositoryWithMediaBinding(pool, fixedBinding{})
	for range 2 {
		if err := repo.withRefusedSFUDemand(ctx, tenant, space, mediaplane.ErrPlacementRefused); !errors.Is(err, mediaplane.ErrPlacementRefused) {
			t.Fatalf("the refusal came back as %v", err)
		}
		if !notified() {
			t.Fatal("a refused Episode did not wake the controller")
		}
	}
	unavailable := errors.New("database unavailable")
	if err := repo.withRefusedSFUDemand(ctx, tenant, other, unavailable); err != unavailable {
		t.Fatalf("another error came back as %v", err)
	}
	pending := func(at time.Time) []int32 {
		t.Helper()
		rows, err := sqlc.New(pool).ListSFUPendingDemand(ctx, timestamptzValue(at))
		if err != nil {
			t.Fatal(err)
		}
		sizes := make([]int32, 0, len(rows))
		for _, row := range rows {
			sizes = append(sizes, row.ExpectedSize)
		}
		return sizes
	}
	if got := pending(time.Now()); !slices.Equal(got, []int32{9}) {
		t.Fatalf("pending demand %v, want one Episode of 9", got)
	}
	if got := pending(time.Now().Add(3 * time.Minute)); len(got) != 0 {
		t.Fatalf("pending demand three minutes on %v, want none", got)
	}
}
