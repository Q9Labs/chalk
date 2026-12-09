package postgres

import (
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

// A booked class the SFU refused for room is still its booking: the plan counts the booking once and drops the
// pending row, while a refused class with no booking stays pending.
func TestRefusedBookedClassCountsOnceAsItsBooking(t *testing.T) {
	now := time.Now()
	tenant := pgtype.UUID{Bytes: [16]byte{1}, Valid: true}
	booked, unbooked := pgtype.UUID{Bytes: [16]byte{2}, Valid: true}, pgtype.UUID{Bytes: [16]byte{3}, Valid: true}
	demand := buildSFUWindowDemand(now, time.Hour, nil, []sqlc.ListUpcomingScheduledEpisodesRow{{
		TenantID: tenant, SpaceID: booked, ParticipantCount: 8,
		StartsAt: pgtype.Timestamptz{Time: now, Valid: true}, ExpectedEndsAt: pgtype.Timestamptz{Time: now.Add(time.Hour), Valid: true},
	}}, []sqlc.ListSFUPendingDemandRow{
		{TenantID: tenant, SpaceID: booked, ExpectedSize: 8},
		{TenantID: tenant, SpaceID: unbooked, ExpectedSize: 4},
	})
	if len(demand.Bookings) != 1 || !slices.Equal(demand.Pending, []int{4}) {
		t.Fatalf("bookings %+v, pending %v: want the booking once and only the unbooked class pending", demand.Bookings, demand.Pending)
	}
}
