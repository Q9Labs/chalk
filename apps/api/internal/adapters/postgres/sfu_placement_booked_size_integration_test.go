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
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// A new Episode is sized by the booking of its own Space whose lookahead has opened and which has
// not ended, the one starting nearest now when two overlap; another Space's larger booking, a
// cancelled one and one beyond the lookahead do not count.
func TestPlacementReadsTheBookedSizeOfItsOwnClass(t *testing.T) {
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
	tenant := accountTenantIntegrationID(t)
	space, other := newTestID(t), newTestID(t)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("insert into tenants(id, name) values ($1, 'Booked size fixture')", tenant.Bytes())
	defer func() {
		if _, err := pool.Exec(context.Background(), "delete from scheduled_episodes where tenant_id = $1", tenant.Bytes()); err != nil {
			t.Errorf("remove booking fixtures: %v", err)
		}
		if _, err := pool.Exec(context.Background(), "delete from spaces where tenant_id = $1", tenant.Bytes()); err != nil {
			t.Errorf("remove space fixtures: %v", err)
		}
		if _, err := pool.Exec(context.Background(), "delete from tenants where id = $1", tenant.Bytes()); err != nil {
			t.Errorf("remove tenant fixture: %v", err)
		}
	}()
	for _, id := range []utilities.ID{space, other} {
		exec("insert into spaces(id, name, tenant_id, slug, media_plane) values ($1, 'Booked size', $2, $3, $4)", id.Bytes(), tenant.Bytes(), "booked-size-"+id.String(), string(mediaplane.ProviderChalkSFU))
	}
	now := time.Now().UTC().Truncate(time.Second)
	book := func(space utilities.ID, startsIn time.Duration, participants int, cancelled bool) {
		t.Helper()
		roster := make([]string, participants)
		for i := range roster {
			roster[i] = "student"
		}
		var cancelledAt any
		if cancelled {
			cancelledAt = now
		}
		exec(`insert into scheduled_episodes(tenant_id, space_id, id, starts_at, expected_ends_at, expected_participants, cancelled_at)
			values ($1, $2, $3, $4, $5, to_jsonb($6::text[]), $7)`,
			tenant.Bytes(), space.Bytes(), newTestID(t).Bytes(), now.Add(startsIn), now.Add(startsIn+time.Hour), roster, cancelledAt)
	}
	booked := func(space utilities.ID) int32 {
		t.Helper()
		size, err := sqlc.New(pool).ReadSFUPlacementBookedSize(ctx, sqlc.ReadSFUPlacementBookedSizeParams{
			TenantID: uuid(tenant), SpaceID: uuid(space), ObservedAt: timestamptzValue(now), LookaheadSeconds: sfufleet.Lookahead.Seconds(),
		})
		if err != nil {
			t.Fatal(err)
		}
		return size
	}
	if got := booked(space); got != 0 {
		t.Fatalf("an unbooked Space read %d, want 0", got)
	}
	book(space, sfufleet.Lookahead+time.Minute, 12, false) // beyond the lookahead
	book(space, 2*time.Minute, 9, true)                    // cancelled
	book(other, 0, 15, false)                              // another Space
	book(space, -50*time.Minute, 3, false)                 // started 50 minutes ago and still running
	book(space, 5*time.Minute, 8, false)                   // starts in 5 minutes, the nearest
	if got := booked(space); got != 8 {
		t.Fatalf("booked size %d, want 8 from the class starting nearest now", got)
	}
}
