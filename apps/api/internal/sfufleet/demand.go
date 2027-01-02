// Package sfufleet plans and reconciles scheduled Chalk SFU capacity.
package sfufleet

import (
	"cmp"
	"slices"
	"time"
)

// DefaultExpectedParticipants sizes a class with no booking, as API placement does
// (mediaplane.DefaultExpectedParticipants).
const DefaultExpectedParticipants = 4

// MinimumBookedParticipants is the least a booked class is planned for, as API placement does
// (mediaplane.MinimumBookedParticipants).
const MinimumBookedParticipants = 3

// Booking is a scheduled class. Covered means a live Episode already is that class, so the live
// class carries its demand. Region is the region nearest the caller when the class tried to start and
// was refused, else empty (the home region): a booking names no caller.
type Booking struct {
	StartsAt     time.Time
	EndsAt       time.Time
	Participants int
	Covered      bool
	Region       string
}

// LiveClass is a running Episode on the Chalk SFU: the node boot it is bound to, when it started,
// the Participants in it now and the size it was placed for (its booking, or
// DefaultExpectedParticipants).
type LiveClass struct {
	Boot         NodeBoot
	StartedAt    time.Time
	Participants int
	Expected     int
}

// PendingClass is a class refused or waiting for room: its expected size and the window region nearest the person
// who started it, empty when unknown (the home region).
type PendingClass struct {
	Expected int
	Region   string
}

// Demand is what the fleet must hold: live classes and their remaining growth, classes refused or
// waiting for room (Pending), and the booked classes ahead.
type Demand struct {
	Live     []LiveClass
	Pending  []PendingClass
	Bookings []Booking
}

// bookedSets returns, for each moment a booked class starts within the lookahead, the expected
// sizes of the booked classes (not yet live) running then. Every set is a candidate peak: the set
// with the most packets need not need the most nodes when another holds a larger class, so the
// planner packs each. Two classes that do not overlap share capacity, so a day of back-to-back
// classes asks for one class's room.
func bookedSets(bookings []Booking, now time.Time, lookahead time.Duration) [][]int {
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
	var sets [][]int
	for i, edge := range edges {
		if !edge.start {
			delete(active, edge.index)
			continue
		}
		active[edge.index] = true
		// Classes that start together form one set, judged after the last of them starts.
		if next := i + 1; next < len(edges) && edges[next].start && edges[next].at.Equal(edge.at) {
			continue
		}
		set := make([]int, 0, len(active))
		for index := range active {
			set = append(set, bookedSize(bookings[index].Participants))
		}
		sets = append(sets, set)
	}
	return sets
}

// bookedSize is the size a booking is planned at: its headcount, at least MinimumBookedParticipants,
// or DefaultExpectedParticipants when it names none, as API placement sizes it.
func bookedSize(participants int) int {
	if participants > 0 {
		return max(participants, MinimumBookedParticipants)
	}
	return DefaultExpectedParticipants
}

func boolRank(start bool) int {
	if start {
		return 1
	}
	return 0
}
