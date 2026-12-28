package postgres

import "testing"

func TestOnlyAnActiveEpisodeStartsADeadlinePass(t *testing.T) {
	f := newSchedulerFixture(t)
	repository := NewEpisodeLifecycleRepository(savepointTransactor{f.tx})
	// A temporary table hides the real one, whatever other tests left in it.
	if _, err := f.tx.Exec(f.ctx, `create temporary table episodes (status text) on commit drop`); err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct {
		status string
		want   bool
	}{{"ended", false}, {"ending", false}, {"active", true}} {
		if _, err := f.tx.Exec(f.ctx, `insert into episodes values ($1)`, step.status); err != nil {
			t.Fatal(err)
		}
		if active, err := repository.AnyActiveEpisode(f.ctx); err != nil || active != step.want {
			t.Fatalf("with an %s Episode a pass has work = %t (%v), want %t", step.status, active, err, step.want)
		}
	}
}
