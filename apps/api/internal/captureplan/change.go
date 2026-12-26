package captureplan

import (
	"context"
	"time"
)

// Change is a plan newer than the one a worker holds, with when it took effect. Both times count from the moment the
// API took up the worker's request, so the worker needs no clock in common with the database: added to the moment it
// asked, they never come out later than the truth.
type Change struct {
	Plan Plan
	// Read is when the API last began to read the database. A track in both plans was allowed until then.
	Read time.Duration
	// Ended is when each track of the held plan that this plan does not record stopped being allowed. It is negative
	// when that was before the request, as after an outage. A track that no record explains is missing.
	Ended map[PublicationReference]time.Duration
	// Untimed is set when the API that answered is of an earlier release and says neither.
	Untimed bool
}

// removedTracks are the tracks of held that next does not record. A plan that stops the capture records none.
func removedTracks(held, next Plan) []TrackSnapshot {
	kept := make(map[TrackSnapshot]bool)
	if next.StopState() == StopStateRunning {
		for _, track := range next.tracks {
			kept[track] = true
		}
	}
	var removed []TrackSnapshot
	for _, track := range held.tracks {
		if !kept[track] {
			removed = append(removed, track)
		}
	}
	return removed
}

// read reads the newest plan and when it took effect. The plan is outdated when no record says why a track left it: an
// unmute takes the mute's record away, and may do so after the plan was read.
func (s Service) read(ctx context.Context, input WaitInput, started time.Time) (change Change, outdated bool, err error) {
	read := s.nowUTC()
	plan, err := s.reconcile(ctx, input)
	if err != nil {
		return Change{}, false, err
	}
	change = Change{Plan: plan, Read: read.Sub(started)}
	if input.AfterRevision == 0 {
		return change, false, nil
	}
	held, err := s.repository.Held(ctx, input)
	if err != nil {
		return Change{}, false, err
	}
	removed := removedTracks(held, plan)
	if len(removed) == 0 {
		return change, false, nil
	}
	asked := s.nowUTC()
	ages, err := s.repository.EndedAgo(ctx, held, removed, plan.StopState() != StopStateRunning)
	if err != nil {
		return Change{}, false, err
	}
	change.Ended = make(map[PublicationReference]time.Duration, len(ages))
	for publication, age := range ages {
		change.Ended[publication] = min(asked.Sub(started)-age, change.Read)
	}
	return change, len(change.Ended) < len(removed), nil
}
