package postgres

import (
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

// buildSFUWindowDemand turns live Episodes and upcoming bookings into plan demand. A live Episode that started inside
// a booking's window is that booking's class: the booking is covered, and a class placed before bindings carried their
// expected size takes the booking's headcount.
func buildSFUWindowDemand(now time.Time, lookahead time.Duration, live []sqlc.ListSFULiveDemandRow, planned []sqlc.ListUpcomingScheduledEpisodesRow, pending []sqlc.ListSFUPendingDemandRow) sfufleet.Demand {
	demand := sfufleet.Demand{Live: make([]sfufleet.LiveClass, 0, len(live))}
	liveSpaces := make(map[sfuWindowSpaceKey]int, len(live))
	for _, episode := range live {
		liveSpaces[sfuWindowSpaceKey{episode.TenantID.Bytes, episode.SpaceID.Bytes}] = len(demand.Live)
		demand.Live = append(demand.Live, sfufleet.LiveClass{
			Boot:         sfufleet.NodeBoot{Node: episode.Node, Incarnation: episode.NodeIncarnation},
			StartedAt:    episode.StartedAt.Time,
			Participants: int(episode.Participants), Expected: int(episode.Expected),
		})
	}
	demand.Bookings = make([]sfufleet.Booking, 0, len(planned))
	starting := refusedBookings(now, lookahead, planned, pending)
	refusedIn := make(map[sfuWindowSpaceKey]string, len(pending))
	for _, class := range pending {
		refusedIn[sfuWindowSpaceKey{class.TenantID.Bytes, class.SpaceID.Bytes}] = class.Region
	}
	for i := len(planned) - 1; i >= 0; i-- {
		booking := planned[i]
		if !mediaplane.TenantMediaEnabled(booking.MediaPlaneProviderConfig) {
			continue
		}
		start, end := booking.StartsAt.Time, booking.ExpectedEndsAt.Time
		key := sfuWindowSpaceKey{booking.TenantID.Bytes, booking.SpaceID.Bytes}
		covered := false
		if index, ok := liveSpaces[key]; ok && startedInWindow(live[index].StartedAt, start, end, now, lookahead) {
			covered = true
			if demand.Live[index].Expected == 0 {
				demand.Live[index].Expected = int(booking.ParticipantCount)
			}
			delete(liveSpaces, key)
		}
		region := ""
		if index, ok := starting[key]; ok && index == i {
			// The class is trying to start now, near the caller its refusal named, so its booking's demand starts now,
			// in that region.
			region = refusedIn[key]
			if start.After(now) {
				start = now
			}
		}
		demand.Bookings = append(demand.Bookings, sfufleet.Booking{
			StartsAt: start, EndsAt: end, Participants: int(booking.ParticipantCount), Covered: covered, Region: region,
		})
	}
	// A refused class that belongs to a booking is that booking's demand, counted from now above.
	for _, class := range pending {
		if _, ok := starting[sfuWindowSpaceKey{class.TenantID.Bytes, class.SpaceID.Bytes}]; !ok {
			demand.Pending = append(demand.Pending, sfufleet.PendingClass{Expected: int(class.ExpectedSize), Region: class.Region})
		}
	}
	for i := range demand.Live {
		if demand.Live[i].Expected == 0 {
			demand.Live[i].Expected = sfufleet.DefaultExpectedParticipants
		}
	}
	return demand
}

// startedInWindow reports whether a live Episode that started at started belongs to the booking from start to end:
// the booking has started, and the Episode started inside its lookahead window and before it ended.
func startedInWindow(started pgtype.Timestamptz, start, end, now time.Time, lookahead time.Duration) bool {
	return started.Valid && !start.After(now) && !started.Time.Before(start.Add(-lookahead)) && started.Time.Before(end)
}

// refusedBookings maps each refused class's Space to the index in planned of the booking it belongs to, the one
// placement sizes it by (ReadSFUPlacementBookedSize): its lookahead window has opened, it has not ended, and it
// starts nearest now. Only that booking starts now; a later booking in the same Space keeps its own start, so
// back-to-back classes do not look like an overlap that needs another node.
func refusedBookings(now time.Time, lookahead time.Duration, planned []sqlc.ListUpcomingScheduledEpisodesRow, pending []sqlc.ListSFUPendingDemandRow) map[sfuWindowSpaceKey]int {
	refused := make(map[sfuWindowSpaceKey]bool, len(pending))
	for _, class := range pending {
		refused[sfuWindowSpaceKey{class.TenantID.Bytes, class.SpaceID.Bytes}] = true
	}
	starting := make(map[sfuWindowSpaceKey]int, len(pending))
	for i, booking := range planned {
		key := sfuWindowSpaceKey{booking.TenantID.Bytes, booking.SpaceID.Bytes}
		start := booking.StartsAt.Time
		if !refused[key] || start.After(now.Add(lookahead)) || !booking.ExpectedEndsAt.Time.After(now) {
			continue
		}
		if best, ok := starting[key]; !ok || start.Sub(now).Abs() < planned[best].StartsAt.Time.Sub(now).Abs() {
			starting[key] = i
		}
	}
	return starting
}
