package captureplan

import (
	"context"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// changingRepository has nothing new until the wake, then a plan without the microphone that was muted age ago.
type changingRepository struct {
	Repository
	held, next Plan
	woken      chan struct{}
	age        time.Duration
	removed    []TrackSnapshot
	stopped    bool
}

func (r *changingRepository) Reconcile(context.Context, WaitInput) (Plan, error) {
	select {
	case <-r.woken:
		return r.next, nil
	default:
		return Plan{}, ErrNoChange
	}
}

func (r *changingRepository) Held(context.Context, WaitInput) (Plan, error) { return r.held, nil }

func (r *changingRepository) EndedAgo(_ context.Context, _ Plan, removed []TrackSnapshot, stopped bool) (map[PublicationReference]time.Duration, error) {
	r.removed, r.stopped = removed, stopped
	return map[PublicationReference]time.Duration{removed[0].PublicationReference: r.age}, nil
}

func changePlan(t *testing.T, input WaitInput, revision captureplane.PlanRevision, stop StopState, tracks ...TrackSnapshot) Plan {
	t.Helper()
	now := time.Now().UTC()
	plan := PlanInput{
		Authority: input.Authority(), Revision: revision, LayoutProfile: LayoutProfileComposite720PV1,
		ParticipantLimit: MaximumParticipants, InputBitrateBPS: MaximumInputBitrateBPS, EffectiveDeadline: now.Add(time.Hour), StopState: stop,
		Participants: []ParticipantSnapshot{{ID: input.TenantID, Generation: 1, DisplayName: "Participant", JoinOrdinal: 1, Lifecycle: ParticipantActive}},
		Tracks:       tracks,
	}
	if stop != StopStateRunning {
		plan.StopRequestedAt = now
	}
	built, err := NewPlan(plan)
	if err != nil {
		t.Fatal(err)
	}
	return built
}

func TestAChangeSaysWhenEachRemovedTrackEnded(t *testing.T) {
	const wait, age = 300 * time.Millisecond, 100 * time.Millisecond
	input := waitInputFixture(t, 5*time.Second)
	track := func(name string, source captureplane.TrackSource, kind captureplane.TrackKind) TrackSnapshot {
		return TrackSnapshot{
			ParticipantID: input.TenantID, ParticipantGeneration: 1, Source: source, Kind: kind, OwnerReference: "owner", OwnerMID: captureplane.ProviderReference(name),
			TrackReference: captureplane.ProviderReference(name), PublicationReference: PublicationReference(name), RequestedLayer: captureplane.TrackLayerAuto,
		}
	}
	microphone := track("microphone", captureplane.TrackSourceMicrophone, captureplane.TrackKindAudio)
	camera := track("camera", captureplane.TrackSourceCamera, captureplane.TrackKindVideo)
	for name, test := range map[string]struct {
		next    Plan
		removed int
	}{
		"mute": {next: changePlan(t, input, 2, StopStateRunning, camera), removed: 1},
		"stop": {next: changePlan(t, input, 2, StopStateRequested, camera, microphone), removed: 2},
	} {
		t.Run(name, func(t *testing.T) {
			repository := &changingRepository{held: changePlan(t, input, 1, StopStateRunning, camera, microphone), next: test.next, woken: make(chan struct{}), age: age}
			wake := &fakeWake{}
			wake.listening.Store(true)
			time.AfterFunc(wait, func() { close(repository.woken); wake.wake() })
			change, err := NewService(repository, wake).Wait(t.Context(), input)
			if err != nil {
				t.Fatal(err)
			}
			if len(repository.removed) != test.removed || repository.stopped != (name == "stop") {
				t.Fatalf("asked when %d tracks ended with stopped %v, want %d", len(repository.removed), repository.stopped, test.removed)
			}
			if change.Plan.Revision() != 2 || change.Read < wait || change.Read > wait+100*time.Millisecond {
				t.Fatalf("revision %d was read %v into the wait, want revision 2 at about %v", change.Plan.Revision(), change.Read, wait)
			}
			ended, ok := change.Ended[repository.removed[0].PublicationReference]
			if !ok || ended < wait-age || ended > wait-age+100*time.Millisecond {
				t.Fatalf("the track ended %v into the wait (%v), want about %v", ended, ok, wait-age)
			}
		})
	}
}
