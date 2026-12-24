package postgres_test

import (
	"errors"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

func TestCaptureAttemptsThatStoreMediaKeepTheQuickPace(t *testing.T) {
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

// A fault of fifteen minutes takes the ten quick attempts and then two slow ones. In a class where nobody sends anything
// yet the attempts end the same way.
func TestCaptureRecordsAgainAfterFifteenMinutesWithoutMedia(t *testing.T) {
	for _, before := range []string{"media stored before the fault", "nobody spoke yet", "only a gap stored"} {
		for name, end := range endings {
			t.Run(before+" "+name, func(t *testing.T) {
				b := newCaptureBudget(t)
				quick := budgetAttemptLimit
				switch before {
				case "media stored before the fault":
					b.store(t, "opus")
					end(t, b)
				case "only a gap stored":
					b.store(t, "gap")
					fallthrough
				default:
					end(t, b)
					quick--
				}
				b.spendWithoutMedia(t, end, quick-1)
				b.claimMedia(t)
				b.wantStalledAlert(t, "the tenth attempt still runs", false)
				job := end(t, b)
				for slow := range 3 {
					b.wantSlowRetry(t, job)
					b.wantStalledAlert(t, "the class waits for a slow attempt", true)
					b.pass(t, slowRetryPause)
					b.claimMedia(t)
					b.wantStalledAlert(t, "a slow attempt runs and stored nothing yet", true)
					if slow < 2 {
						job = end(t, b)
					}
				}
				// Somebody speaks and the fault is over: the class is recorded, and the next fault is retried quickly.
				b.store(t, "opus")
				b.wantStalledAlert(t, "the class is recorded again", false)
				spoken := b.lease.CaptureEpoch
				end(t, b)
				b.spendWithoutMedia(t, end, budgetAttemptLimit-1)
				b.claimMedia(t)
				b.endClass(t)
				end(t, b)
				b.finish(t, spoken)
			})
		}
	}
}

func TestClassEndsWhileItsCaptureRetriesSlowly(t *testing.T) {
	for _, stored := range []bool{true, false} {
		for name, end := range endings {
			t.Run(map[bool]string{true: "media stored ", false: "nothing stored "}[stored]+name, func(t *testing.T) {
				b := newCaptureBudget(t)
				quick := budgetAttemptLimit
				if stored {
					b.store(t, "opus")
				} else {
					quick--
				}
				end(t, b)
				b.wantSlowRetry(t, b.spendWithoutMedia(t, end, quick))
				// Past its reservation nothing can record the class, so its capture asks for no machine before the stop.
				_, _, reservationEnds := b.states(t)
				queued := b.queuedForTheFleet(t, reservationEnds.Add(time.Hour))
				b.endClass(t)
				if after := b.queuedForTheFleet(t, reservationEnds.Add(time.Hour)); after != queued+1 {
					t.Fatalf("captures that ask for a machine: %d before the stop, %d after", queued, after)
				}
				b.wantStalledAlert(t, "the class is over", false)
				// The stop does not wait for the slow retry.
				job := b.recover(t)
				if stored {
					if job.State != recordingpipeline.JobStatePending {
						t.Fatalf("the class ended and its pieces were dropped: %s", job.State)
					}
					// Only the first epoch stored media, so only it has a key.
					b.finish(t, 1)
					return
				}
				if recording, reservation, _ := b.states(t); job.State != recordingpipeline.JobStateTerminalFailure || recording != "failed" || reservation != "released" {
					t.Fatalf("nothing was recorded, so there is nothing to finish: job=%s recording=%s reservation=%s", job.State, recording, reservation)
				}
			})
		}
	}
}

// wantSlowRetry checks a capture between two slow attempts: the class still counts as being recorded and keeps its
// reservation, and nothing claims it before its time.
func (b *captureBudget) wantSlowRetry(t *testing.T, job recordingpipeline.Job) {
	t.Helper()
	recording, reservation, _ := b.states(t)
	if job.State != recordingpipeline.JobStatePending || recording != "pending" || reservation != "reserved" {
		t.Fatalf("the class still runs: job=%s recording=%s reservation=%s", job.State, recording, reservation)
	}
	if wait := time.Until(job.AvailableAt); wait < slowRetryPause-time.Minute || wait > slowRetryPause {
		t.Fatalf("the next attempt is due in %s, want %s", wait, slowRetryPause)
	}
	if _, err := b.claim(t); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("the capture was claimed before its slow retry was due: %v", err)
	}
}

// wantStalledAlert runs the query of the alert that tells a person a running class is not being recorded.
func (b *captureBudget) wantStalledAlert(t *testing.T, when string, want bool) {
	t.Helper()
	query, err := os.ReadFile("../../../../../infrastructure/observability/production-alerts/recording-stalled.sql")
	if err != nil {
		t.Fatal(err)
	}
	rows, err := b.tx.Query(t.Context(), string(query))
	if err != nil {
		t.Fatal(err)
	}
	recordings, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	if slices.Contains(recordings, b.f.recordingID.String()) != want {
		t.Fatalf("%s: alert=%v, want %v", when, !want, want)
	}
}

// pass moves the capture's next attempt closer, because the time stands still inside the test's transaction.
func (b *captureBudget) pass(t *testing.T, wait time.Duration) {
	t.Helper()
	execCleanupFixture(t, b.tx, `update recording_jobs set available_at=available_at-$2::bigint*interval '1 second' where id=$1`, b.f.jobID.Bytes(), int64(wait.Seconds()))
}
