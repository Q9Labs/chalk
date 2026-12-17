package postgres

import (
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

// A booked class the SFU refused for room is still its booking: the plan counts the booking once, from now rather
// than its scheduled start since the class is starting already, and drops the pending row, while a refused class
// with no booking stays pending.
func TestRefusedBookedClassCountsOnceAsItsBooking(t *testing.T) {
	now := time.Now()
	tenant := pgtype.UUID{Bytes: [16]byte{1}, Valid: true}
	booked, unbooked := pgtype.UUID{Bytes: [16]byte{2}, Valid: true}, pgtype.UUID{Bytes: [16]byte{3}, Valid: true}
	demand := buildSFUWindowDemand(now, time.Hour, nil, []sqlc.ListUpcomingScheduledEpisodesRow{{
		TenantID: tenant, SpaceID: booked, ParticipantCount: 8,
		StartsAt: pgtype.Timestamptz{Time: now.Add(20 * time.Minute), Valid: true}, ExpectedEndsAt: pgtype.Timestamptz{Time: now.Add(time.Hour), Valid: true},
	}}, []sqlc.ListSFUPendingDemandRow{
		{TenantID: tenant, SpaceID: booked, ExpectedSize: 8},
		{TenantID: tenant, SpaceID: unbooked, ExpectedSize: 4},
	})
	if len(demand.Bookings) != 1 || !demand.Bookings[0].StartsAt.Equal(now) || !slices.Equal(demand.Pending, []sfufleet.PendingClass{{Expected: 4}}) {
		t.Fatalf("bookings %+v, pending %v: want the booking once and only the unbooked class pending", demand.Bookings, demand.Pending)
	}
}

// Only the booking a refused class belongs to, the one starting nearest now, is counted from now. The Space's next
// booking keeps its start, so back-to-back classes never look like two classes at once that need another node.
func TestARefusedClassMovesOnlyItsOwnBookingToNow(t *testing.T) {
	now := time.Now()
	tenant, space := pgtype.UUID{Bytes: [16]byte{1}, Valid: true}, pgtype.UUID{Bytes: [16]byte{2}, Valid: true}
	at := func(minutes int) pgtype.Timestamptz {
		return pgtype.Timestamptz{Time: now.Add(time.Duration(minutes) * time.Minute), Valid: true}
	}
	demand := buildSFUWindowDemand(now, time.Hour, nil, []sqlc.ListUpcomingScheduledEpisodesRow{
		{TenantID: tenant, SpaceID: space, ParticipantCount: 8, StartsAt: at(5), ExpectedEndsAt: at(15)},
		{TenantID: tenant, SpaceID: space, ParticipantCount: 8, StartsAt: at(15), ExpectedEndsAt: at(45)},
	}, []sqlc.ListSFUPendingDemandRow{{TenantID: tenant, SpaceID: space, ExpectedSize: 8}})
	starts := map[time.Time]bool{}
	for _, booking := range demand.Bookings {
		starts[booking.StartsAt] = true
	}
	if len(demand.Bookings) != 2 || !starts[now] || !starts[at(15).Time] || len(demand.Pending) != 0 {
		t.Fatalf("bookings %+v, pending %v: want the first booking from now and the next at its own start", demand.Bookings, demand.Pending)
	}
}

// A booked class refused near a Saudi caller counts in fra1, where its refusal named; the Space's later booking and
// every booking with no refusal stay in the home region.
func TestARefusedBookingTakesTheRegionItsRefusalNamed(t *testing.T) {
	now := time.Now()
	tenant, space, other := pgtype.UUID{Bytes: [16]byte{1}, Valid: true}, pgtype.UUID{Bytes: [16]byte{2}, Valid: true}, pgtype.UUID{Bytes: [16]byte{3}, Valid: true}
	at := func(minutes int) pgtype.Timestamptz {
		return pgtype.Timestamptz{Time: now.Add(time.Duration(minutes) * time.Minute), Valid: true}
	}
	demand := buildSFUWindowDemand(now, time.Hour, nil, []sqlc.ListUpcomingScheduledEpisodesRow{
		{TenantID: tenant, SpaceID: space, ParticipantCount: 8, StartsAt: at(5), ExpectedEndsAt: at(15)},
		{TenantID: tenant, SpaceID: space, ParticipantCount: 8, StartsAt: at(15), ExpectedEndsAt: at(45)},
		{TenantID: tenant, SpaceID: other, ParticipantCount: 4, StartsAt: at(5), ExpectedEndsAt: at(45)},
	}, []sqlc.ListSFUPendingDemandRow{{TenantID: tenant, SpaceID: space, ExpectedSize: 8, Region: "fra1"}})
	regions := map[string]int{}
	for _, booking := range demand.Bookings {
		regions[booking.Region]++
		if booking.Region == "fra1" && !booking.StartsAt.Equal(now) {
			t.Fatalf("the refused booking starts at %v, want now", booking.StartsAt)
		}
	}
	if regions["fra1"] != 1 || regions[""] != 2 {
		t.Fatalf("bookings %+v: want the refused one in fra1 and the other two at home", demand.Bookings)
	}
}
