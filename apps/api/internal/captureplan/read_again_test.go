package captureplan

import (
	"context"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// readsRepository answers each read with the next of plans, and the last one from then on. Each read takes readTakes.
type readsRepository struct {
	held  Plan
	plans []Plan
	ended map[PublicationReference]time.Duration
	reads int
}

const readTakes = 50 * time.Millisecond

func (r *readsRepository) Reconcile(context.Context, WaitInput) (Plan, error) {
	time.Sleep(readTakes)
	plan := r.plans[min(r.reads, len(r.plans)-1)]
	r.reads++
	return plan, nil
}

func (r *readsRepository) Held(context.Context, WaitInput) (Plan, error) { return r.held, nil }

func (r *readsRepository) EndedAgo(context.Context, Plan, []TrackSnapshot, bool) (map[PublicationReference]time.Duration, error) {
	return r.ended, nil
}

// An unmute can land after the plan was read and before the API looks up when the microphone ended. The mute is gone by
// then, so nothing says when it ended, and the plan that leaves the microphone out is out of date.
func TestAPlanIsReadOnceMoreWhenNothingSaysWhenATrackEnded(t *testing.T) {
	input := waitInputFixture(t, 5*time.Second)
	microphone := TrackSnapshot{
		ParticipantID: input.TenantID, ParticipantGeneration: 1, Source: captureplane.TrackSourceMicrophone, Kind: captureplane.TrackKindAudio,
		OwnerReference: "owner", OwnerMID: "microphone", TrackReference: "microphone", PublicationReference: "microphone", RequestedLayer: captureplane.TrackLayerAuto,
	}
	held, muted, unmuted := changePlan(t, input, 1, StopStateRunning, microphone), changePlan(t, input, 2, StopStateRunning), changePlan(t, input, 3, StopStateRunning, microphone)
	for name, test := range map[string]struct {
		plans    []Plan
		ended    map[PublicationReference]time.Duration
		reads    int
		revision captureplane.PlanRevision
	}{
		"unmuted in between":           {plans: []Plan{muted, unmuted}, reads: 2, revision: 3},
		"nothing ever says":            {plans: []Plan{muted}, reads: 2, revision: 2},
		"the mute says":                {plans: []Plan{muted, unmuted}, ended: map[PublicationReference]time.Duration{"microphone": 0}, reads: 1, revision: 2},
		"nothing left the plan at all": {plans: []Plan{unmuted}, reads: 1, revision: 3},
	} {
		t.Run(name, func(t *testing.T) {
			repository := &readsRepository{held: held, plans: test.plans, ended: test.ended}
			change, err := NewService(repository, nil).Wait(t.Context(), input)
			if err != nil {
				t.Fatal(err)
			}
			if repository.reads != test.reads || change.Plan.Revision() != test.revision || len(change.Ended) != len(test.ended) {
				t.Fatalf("%d reads gave revision %d with %d ends, want %d reads, revision %d and %d ends", repository.reads, change.Plan.Revision(), len(change.Ended), test.reads, test.revision, len(test.ended))
			}
			// The last read began when the ones before it were done.
			if began := time.Duration(test.reads-1) * readTakes; change.Read < began || change.Read > began+readTakes {
				t.Fatalf("the plan was read %v into the wait, want about %v", change.Read, began)
			}
		})
	}
}
