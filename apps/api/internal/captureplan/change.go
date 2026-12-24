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

// describe adds to plan when it took effect. read is when the reconcile that found it began.
func (s Service) describe(ctx context.Context, input WaitInput, plan Plan, started, read time.Time) (Change, error) {
	change := Change{Plan: plan, Read: read.Sub(started)}
	if input.AfterRevision == 0 {
		return change, nil
	}
	held, err := s.repository.Held(ctx, input)
	if err != nil {
		return Change{}, err
	}
	removed := removedTracks(held, plan)
	if len(removed) == 0 {
		return change, nil
	}
	asked := s.nowUTC()
	ages, err := s.repository.EndedAgo(ctx, held, removed, plan.StopState() != StopStateRunning)
	if err != nil {
		return Change{}, err
	}
	change.Ended = make(map[PublicationReference]time.Duration, len(ages))
	for publication, age := range ages {
		change.Ended[publication] = min(asked.Sub(started)-age, change.Read)
	}
	return change, nil
}
