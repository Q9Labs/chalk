// Package sfufleet plans and reconciles scheduled Chalk SFU capacity.
package sfufleet

import (
	"cmp"
	"slices"
	"time"
)

// DefaultExpectedParticipants sizes a class with no booking, as API placement does
// (mediaplane.DefaultExpectedParticipants): four reserve as much as six.
const DefaultExpectedParticipants = 4

// Booking is a scheduled class. Covered means a live Episode already is that class, so the live
// class carries its demand.
type Booking struct {
	StartsAt     time.Time
	EndsAt       time.Time
	Participants int
	Covered      bool
}

// LiveClass is a running Episode on the Chalk SFU: the node boot it is bound to, the Participants
// in it now and the size it was placed for (its booking, or DefaultExpectedParticipants).
type LiveClass struct {
	Boot         NodeBoot
	Participants int
	Expected     int
}

// Demand is what the fleet must hold: live classes and their remaining growth, classes refused or
// waiting for room (Pending, by expected size), and the booked classes ahead.
type Demand struct {
	Live     []LiveClass
	Pending  []int
	Bookings []Booking
}

// peakBooked returns the expected sizes of the set of booked classes, not yet live, that overlap
// at the moment their reservations add up the most within the lookahead. Two classes that do not
// overlap share capacity, so a day of back-to-back classes asks for one class's room.
func peakBooked(bookings []Booking, now time.Time, lookahead time.Duration, reservation func(int) int) []int {
	type edge struct {
		at    time.Time
		index int
		start bool
	}
	end := now.Add(lookahead)
	edges := make([]edge, 0, len(bookings)*2)
	for i, booking := range bookings {
		if booking.Covered || !booking.EndsAt.After(now) || !booking.StartsAt.Before(end) {
			continue
		}
		edges = append(edges, edge{booking.StartsAt, i, true}, edge{booking.EndsAt, i, false})
	}
	// At one instant an end comes before a start, so adjacent classes share room.
	slices.SortFunc(edges, func(a, b edge) int {
		if byTime := a.at.Compare(b.at); byTime != 0 {
			return byTime
		}
		return cmp.Compare(boolRank(a.start), boolRank(b.start))
	})
	active := map[int]bool{}
	total, best := 0, 0
	var peak []int
	for _, edge := range edges {
		size := max(bookings[edge.index].Participants, DefaultExpectedParticipants)
		if !edge.start {
			delete(active, edge.index)
			total -= reservation(size)
			continue
		}
		active[edge.index] = true
		total += reservation(size)
		if total > best {
			best, peak = total, peak[:0]
			for index := range active {
				peak = append(peak, max(bookings[index].Participants, DefaultExpectedParticipants))
			}
		}
	}
	return peak
}

func boolRank(start bool) int {
	if start {
		return 1
	}
	return 0
}
