package postgres

import (
	"context"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

// Each live class carries the node boot it is bound to and the size it was placed for: the binding's expected size, else
// the headcount of the booking it started inside, else the unbooked default.
func TestSFUWindowLiveDemandCarriesEachClassNodeAndExpectedSize(t *testing.T) {
	now := time.Now()
	tenant, booked := pgtype.UUID{Bytes: [16]byte{1}, Valid: true}, pgtype.UUID{Bytes: [16]byte{2}, Valid: true}
	started := pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true}
	demand := buildSFUWindowDemand(now, time.Hour, []sqlc.ListSFULiveDemandRow{
		{Node: "standing-a", NodeIncarnation: "boot-1", Participants: 2, Expected: 8},
		{TenantID: tenant, SpaceID: booked, StartedAt: started, Node: "standing-a", NodeIncarnation: "boot-2", Participants: 3},
		{Participants: 1},
	}, []sqlc.ListUpcomingScheduledEpisodesRow{{
		TenantID: tenant, SpaceID: booked, ParticipantCount: 6,
		StartsAt: pgtype.Timestamptz{Time: now.Add(-2 * time.Minute), Valid: true}, ExpectedEndsAt: pgtype.Timestamptz{Time: now.Add(time.Hour), Valid: true},
	}}, nil)
	want := []sfufleet.LiveClass{
		{Boot: sfufleet.NodeBoot{Node: "standing-a", Incarnation: "boot-1"}, Participants: 2, Expected: 8},
		{Boot: sfufleet.NodeBoot{Node: "standing-a", Incarnation: "boot-2"}, StartedAt: started.Time, Participants: 3, Expected: 6},
		{Participants: 1, Expected: sfufleet.DefaultExpectedParticipants},
	}
	if !slices.Equal(demand.Live, want) {
		t.Fatalf("live = %+v, want %+v", demand.Live, want)
	}
	if len(demand.Bookings) != 1 || !demand.Bookings[0].Covered {
		t.Fatalf("bookings = %+v, want the live class's booking covered", demand.Bookings)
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
			jsonb_build_object('media_plane_binding', jsonb_build_object('provider', $4::text, 'adapter_fingerprint', $5::text, 'node', 'standing-a', 'node_incarnation', 'boot-1', 'expected_participants', 8)))`,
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
	if len(rows) != 1 || rows[0].Node != "standing-a" || rows[0].NodeIncarnation != "boot-1" || rows[0].Expected != 8 {
		t.Fatalf("live demand rows = %+v; want one bound to standing-a boot-1 expecting 8", rows)
	}
}
