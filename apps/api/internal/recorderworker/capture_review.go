package recorderworker

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
)

// A capture may keep a track's media only while the plan records that track: a mute, a removal or a stop ends it, and
// nothing that comes after may be stored. The worker holds received media until the API confirms the plan it came under.
//
// One waiting question does all of it. The worker asks for a plan newer than its own, and the API reads the database at
// once, again as soon as the call changes, and otherwise answers "no change" after PlanWait. "No change" confirms the
// media that came before the question. A newer plan says when each track it no longer records ended, on the database's
// clock, so the media up to the mute is kept and the media after it is not, however late the answer is.
//
// Measured on a copy of the production host with a mute or an unmute every half minute: 0.36 ms of database time for each
// recorded second, and 0.40 ms with the sign-in of the worker's requests, against a limit of 0.4. Asking before every
// batch of packets cost production 1.8 ms. The sound up to the last 3 to 128 ms before a mute was kept, against a limit
// of 200 ms, and none after it. Each change costs about 6 ms and a class without changes 0.2 ms a second.

const (
	// captureReadyPlanWait replaces PlanWait until the recording is ready, so that its first media does not wait for the
	// rest of a full PlanWait before the Recording shows as started. That is for the first InitialPlanWait only: a camera
	// that sends nothing can keep the recording from being ready for a whole class.
	captureReadyPlanWait = 200 * time.Millisecond
	// captureUntimedPlanWait replaces PlanWait while an API of an earlier release answers, as after a rollback. It does not
	// say when a track ended, so the media before a mute or a stop is confirmed only up to the question before the last.
	captureUntimedPlanWait = 200 * time.Millisecond
	// captureLastQuestion bounds the question about the last media of a capture that was told to end.
	captureLastQuestion = 2 * time.Second
)

// capturePlanEvent is the API's answer to a question for a newer plan.
type capturePlanEvent struct {
	change    captureplan.Change
	unchanged bool      // there is none, and change says only whether it is Untimed
	asked     time.Time // when the question was sent
	err       error
}

// captureReview decides which of the held media may be stored. Only the capture loop uses it.
type captureReview struct {
	attempt *PionCaptureAttempt
	hold    *captureHold
	writer  *captureBundleWriter
	plan    captureplan.Plan // what the waiting media came under
	until   time.Time        // the media up to here is decided
	ended   bool             // the last question was asked
}

// settle hands the writer the media that answer confirms.
func (r *captureReview) settle(answer capturePlanEvent) error {
	if err := r.writer.takePackets(r.review(answer)); err != nil || !answer.unchanged {
		return err
	}
	return r.writer.checkpoint(r.until)
}

// review takes the media that answer confirms for the writer and drops what came after its track ended. The rest goes
// on waiting for the next answer.
func (r *captureReview) review(answer capturePlanEvent) []*heldBatch {
	limits := make(map[captureplane.PulledCaptureTrack]captureLimit)
	confirmed := r.hold.take(func(media heldMedia) captureRuling {
		track := media.track.CaptureTrack()
		limit, known := limits[track]
		if !known {
			limit = r.limit(track, answer)
			limits[track] = limit
		}
		if media.at.After(limit.until) {
			return limit.after
		}
		return captureKeep
	})
	r.until = r.beforeDeadline(answer.asked.Add(answer.change.Read))
	if !answer.unchanged {
		r.plan = answer.change.Plan
	}
	return confirmed
}

// captureLimit is how far one track's media may be kept, and what becomes of the media after that.
type captureLimit struct {
	until time.Time
	after captureRuling
}

func (r *captureReview) limit(track captureplane.PulledCaptureTrack, answer capturePlanEvent) captureLimit {
	held, ok := capturePlanTrack(r.plan, track)
	if !ok {
		return captureLimit{after: captureDrop}
	}
	if !answer.unchanged {
		if _, ok := capturePlanTrack(answer.change.Plan, track); !ok {
			// Without a time, the last answer that confirmed the track is all there is.
			ended, known := answer.change.Ended[held.PublicationReference]
			if !known {
				return captureLimit{until: r.until, after: captureDrop}
			}
			return captureLimit{until: r.beforeDeadline(answer.asked.Add(ended)), after: captureDrop}
		}
	}
	return captureLimit{until: r.beforeDeadline(answer.asked.Add(answer.change.Read)), after: captureWait}
}

func (r *captureReview) beforeDeadline(at time.Time) time.Time {
	if ends := r.attempt.authority.EndsAt(); !ends.IsZero() && at.After(ends) {
		return ends
	}
	return at
}

// finish asks once more about the media a capture still holds when it ends. While the capture is not cancelled the
// question waits out an outage like any other. When the API does not confirm the media, it is not stored.
func (r *captureReview) finish(ctx context.Context) {
	if r == nil || r.ended || r.plan.StopState() != captureplan.StopStateRunning || r.hold.empty() {
		return
	}
	r.ended = true
	if ctx.Err() != nil {
		last, cancel := context.WithTimeout(context.WithoutCancel(ctx), captureLastQuestion)
		defer cancel()
		ctx = last
	}
	answer, err := r.attempt.waitForPlan(ctx, r.plan.Revision(), captureplan.MinimumWait)
	if err == nil {
		// The writer reports its own failure when it closes.
		_ = r.settle(answer)
	}
}

// mediaFailed ends the media after a reader failed, once the media before the failure is settled.
func (r *captureReview) mediaFailed(ctx context.Context, failure error) error {
	failure = r.closed(ctx, failure)
	if errors.Is(failure, capturesignaling.ErrMediaStopped) || errors.Is(failure, context.Canceled) {
		return failure // the class or the recorder stopped, and the media with it
	}
	r.finish(ctx)
	return errors.Join(failure, r.writer.endMedia(r.attempt.config.Now()))
}

// waitForPlan asks the API for a plan newer than afterRevision; zero asks for the current one. The question repeats
// through an outage while the media it would confirm waits in the captureHold.
func (a *PionCaptureAttempt) waitForPlan(ctx context.Context, afterRevision captureplane.PlanRevision, wait time.Duration) (answer capturePlanEvent, err error) {
	err = a.throughOutage(ctx, func() error {
		lease := a.currentLease()
		authority := captureplan.PlanAuthority{
			PlanHandle: a.authority.PlanHandle, TenantID: a.authority.TenantID, SpaceID: a.authority.SpaceID,
			EpisodeID: a.authority.EpisodeID, RecordingID: a.authority.RecordingID, JobID: a.authority.JobID,
			AttemptCount: a.authority.AttemptCount, FencingGeneration: a.authority.FencingGeneration,
			CaptureEpoch: a.authority.CaptureEpoch, EnvelopeDigest: a.authority.EnvelopeDigest,
		}
		answer = capturePlanEvent{asked: a.config.Now().UTC()}
		var err error
		answer.change, err = a.plans.WaitForPlan(ctx, captureplan.NewWaitInput(authority, captureplan.WorkerLease{Owner: lease.Owner, Token: lease.Token, ExpiresAt: lease.ExpiresAt}, afterRevision, wait))
		if errors.Is(err, ErrNoChange) || errors.Is(err, captureplan.ErrNoChange) || errors.Is(err, captureplan.ErrWaitTimeout) {
			var none NoChangeError
			answer.unchanged, answer.change.Untimed = true, errors.As(err, &none) && none.Untimed
			return nil
		}
		// After a failure an API of an earlier release may answer. The next question is short, so that its answer soon says.
		wait = min(wait, captureUntimedPlanWait)
		return err
	})
	return answer, err
}

// planLoop keeps one question waiting at the API for as long as the capture runs.
func (a *PionCaptureAttempt) planLoop(ctx context.Context, output chan<- capturePlanEvent, afterRevision captureplane.PlanRevision) {
	untimed := false
	mediaExpected := a.config.Now().Add(a.config.InitialPlanWait)
	for ctx.Err() == nil {
		wait := a.config.PlanWait
		if !a.isReady() && a.config.Now().Before(mediaExpected) {
			wait = min(wait, captureReadyPlanWait)
		}
		if untimed {
			wait = min(wait, captureUntimedPlanWait)
		}
		answer, err := a.waitForPlan(ctx, afterRevision, wait)
		answer.err = err
		if err == nil && answer.change.Untimed != untimed {
			untimed = answer.change.Untimed
			a.logPlanQuestions(ctx, untimed)
		}
		// The capture loop applies each plan before the next one can retire its tracks. Polling must not mutate the peer
		// ahead of that loop.
		if sendCapturePlanEvent(ctx, output, answer) != nil || err != nil {
			return
		}
		if !answer.unchanged {
			afterRevision = answer.change.Plan.Revision()
		}
	}
}

func (a *PionCaptureAttempt) logPlanQuestions(ctx context.Context, untimed bool) {
	level, message, wait := slog.LevelInfo, "the API says when a track ended again; asking about the plan at the usual pace", a.config.PlanWait
	if untimed {
		level, message, wait = slog.LevelWarn, "the API does not say when a track ended; asking about the plan more often", captureUntimedPlanWait
	}
	slog.Log(ctx, level, message, "event", "recording.capture_plan_questions", "recording_id", a.authority.RecordingID.String(), "untimed", untimed, "wait_ms", wait.Milliseconds())
}

func (a *PionCaptureAttempt) isReady() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.ready
}

func sendCapturePlanEvent(ctx context.Context, output chan<- capturePlanEvent, event capturePlanEvent) error {
	select {
	case output <- event:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// capturePlanTrack is track as plan records it; a plan that stops the capture records nothing.
func capturePlanTrack(plan captureplan.Plan, track captureplane.PulledCaptureTrack) (captureplan.TrackSnapshot, bool) {
	if plan.StopState() != captureplan.StopStateRunning {
		return captureplan.TrackSnapshot{}, false
	}
	for _, desired := range plan.Tracks() {
		if desired.OwnerReference == track.OwnerReference && desired.TrackReference == track.TrackReference &&
			desired.ParticipantID == track.ParticipantID && desired.ParticipantGeneration == track.ParticipantGeneration &&
			desired.Source == track.Source && desired.Kind == track.Kind {
			return desired, true
		}
	}
	return captureplan.TrackSnapshot{}, false
}
