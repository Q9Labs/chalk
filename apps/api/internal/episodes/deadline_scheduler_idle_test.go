package episodes

import (
	"context"
	"errors"
	"testing"
)

type quietRepository struct {
	active bool
	err    error
	passes int
}

func (r *quietRepository) AnyActiveEpisode(context.Context) (bool, error) { return r.active, r.err }

func (r *quietRepository) EnqueueDueEpisodeDeadlines(context.Context, int32) (DeadlineCycle, error) {
	r.passes++
	return DeadlineCycle{}, nil
}

func TestTheDeadlineSchedulerPassesOnlyWhileACallIsOn(t *testing.T) {
	lost := errors.New("connection lost")
	for _, test := range []struct {
		name       string
		repository quietRepository
		wantPasses int
		wantErr    error
	}{
		{name: "nobody is in a call"},
		{name: "a call is on", repository: quietRepository{active: true}, wantPasses: 1},
		{name: "the look fails", repository: quietRepository{err: lost}, wantErr: lost},
	} {
		t.Run(test.name, func(t *testing.T) {
			repository := test.repository
			scheduler := NewDeadlineScheduler(&repository, 0, 0)
			if err := scheduler.runCycle(t.Context()); !errors.Is(err, test.wantErr) {
				t.Fatalf("cycle error = %v, want %v", err, test.wantErr)
			}
			if repository.passes != test.wantPasses {
				t.Errorf("the scheduler ran %d passes, want %d", repository.passes, test.wantPasses)
			}
			if healthy := !scheduler.lastSuccess.IsZero(); healthy != (test.wantErr == nil) {
				t.Errorf("the scheduler counts the cycle as a success = %t", healthy)
			}
		})
	}
}
