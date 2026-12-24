package postgres_test

import (
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

func TestCaptureAttemptsThatStoreMediaNeverUseUpTheBudget(t *testing.T) {
	for name, end := range endings {
		t.Run(name, func(t *testing.T) {
			b := newCaptureBudget(t)
			// A long class: more faults than the limit, each after new media.
			for range budgetAttemptLimit + 5 {
				b.store(t, "opus")
				if job := end(t, b); job.State != recordingpipeline.JobStatePending {
					t.Fatalf("attempt %d stored media and still ended the capture: %s", b.lease.AttemptCount, job.State)
				}
				b.claimMedia(t)
			}
			// The same loop ends with the class: nothing records after the stop, and what is stored is finished.
			b.store(t, "opus")
			lastEpoch := b.lease.CaptureEpoch
			b.endClass(t)
			if job := end(t, b); job.State != recordingpipeline.JobStatePending {
				t.Fatalf("the stopped class lost its pieces: %s", job.State)
			}
			b.finish(t, lastEpoch)
		})
	}
}

func TestCaptureOutOfAttemptsIsFinishedFromItsPieces(t *testing.T) {
	for name, end := range endings {
		t.Run(name, func(t *testing.T) {
			b := newCaptureBudget(t)
			b.store(t, "opus")
			b.store(t, "opus")
			end(t, b)
			queued := b.queuedForTheFleet(t, time.Now())
			job := b.spendWithoutMedia(t, end, budgetAttemptLimit)
			recording, reservation, reservationEnds := b.states(t)
			if job.State != recordingpipeline.JobStatePending || recording != "pending" {
				t.Fatalf("a capture with pieces must wait for the class to end: job=%s recording=%s", job.State, recording)
			}
			// A class may outlast the reserved time of its recording.
			if reservation != "released" || b.queuedForTheFleet(t, reservationEnds.Add(time.Hour)) != queued-1 {
				t.Fatalf("a waiting capture must hold no recorder place: available=%s ends=%s reservation=%s", job.AvailableAt, reservationEnds, reservation)
			}
			if _, err := b.claim(t); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("the budget is gone, yet the capture was claimed: %v", err)
			}
			if _, err := b.repository.Fail(t.Context(), recordingpipeline.FailureInput{LeaseInput: b.lease, AvailableAt: time.Now(), ErrorCode: "capture_attempt_failed", ErrorDetail: "late"}); !errors.Is(err, recordingpipeline.ErrJobNotFound) {
				t.Fatalf("a worker without the lease changed the waiting capture: %v", err)
			}
			b.endClass(t)
			if job := b.recover(t); job.State != recordingpipeline.JobStatePending {
				t.Fatalf("the class ended and its pieces were dropped: %s", job.State)
			}
			// Only the first epoch stored media, so only it has a key.
			b.finish(t, 1)
		})
	}
}

func TestCaptureBudgetCountsOnlyAttemptsInARowWithoutMedia(t *testing.T) {
	for name, end := range endings {
		t.Run(name, func(t *testing.T) {
			b := newCaptureBudget(t)
			b.store(t, "opus")
			end(t, b)
			b.spendWithoutMedia(t, end, budgetAttemptLimit-1)
			b.claimMedia(t)
			b.store(t, "opus")
			end(t, b)
			b.spendWithoutMedia(t, end, budgetAttemptLimit-1)
			b.claimMedia(t)
		})
	}
}

func TestCaptureWithoutAnyMediaStillFails(t *testing.T) {
	for _, stored := range []string{"nothing", "gap"} {
		for name, end := range endings {
			t.Run(stored+" "+name, func(t *testing.T) {
				b := newCaptureBudget(t)
				if stored == "gap" {
					b.store(t, "gap")
				}
				end(t, b)
				job := b.spendWithoutMedia(t, end, budgetAttemptLimit-1)
				if recording, reservation, _ := b.states(t); job.State != recordingpipeline.JobStateTerminalFailure || recording != "failed" || reservation != "released" {
					t.Fatalf("nothing was recorded, so there is nothing to finish: job=%s recording=%s reservation=%s", job.State, recording, reservation)
				}
			})
		}
	}
}
