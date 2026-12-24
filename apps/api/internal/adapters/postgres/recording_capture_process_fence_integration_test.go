package postgres_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// Between the end of a lease and its recovery only the lease's fence protects the class. Everything here runs in one
// transaction, whose now() is older than the end of the lease: the time comparison alone would let these writes through.
func TestAnEndedLeaseRefusesEveryWrite(t *testing.T) {
	p := newRecorderProcesses(t)
	process := newCaptureRetryID(t)
	p.register(t, process, 0)
	_, lease, err := p.claimAs(t, p.worker, process)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.repository.Heartbeat(t.Context(), lease); err != nil {
		t.Fatalf("heartbeat before the end: %v", err)
	}
	if ended, err := p.queries.EndRecordingCaptureLeases(t.Context(), cleanupUUID(p.workerID)); err != nil || len(ended) != 1 {
		t.Fatalf("ended=%d err=%v", len(ended), err)
	}
	for name, write := range map[string]func() error{
		"heartbeat":  func() error { _, err := p.repository.Heartbeat(t.Context(), lease); return err },
		"relinquish": func() error { _, err := p.repository.RelinquishCapture(t.Context(), lease); return err },
		"complete":   func() error { _, err := p.repository.Complete(t.Context(), lease); return err },
		"finish": func() error {
			_, err := p.repository.CompleteCapture(t.Context(), lease, newCaptureRetryID(t))
			return err
		},
		"fail": func() error {
			_, err := p.repository.Fail(t.Context(), recordingpipeline.FailureInput{LeaseInput: lease, AvailableAt: time.Now(), ErrorCode: "late"})
			return err
		},
	} {
		if err := write(); !errors.Is(err, recordingpipeline.ErrJobNotFound) {
			t.Errorf("%s with the ended lease = %v, want ErrJobNotFound", name, err)
		}
	}
}

// Every statement that takes a lease must compare the job's own token, which is what ending a lease changes. The four
// exceptions make a lease or only read what a finished one left.
func TestEveryStatementThatTakesALeaseComparesTheJobsToken(t *testing.T) {
	exempt := map[string]bool{
		"ClaimRecordingJob": true, "InsertRecordingJobAttemptAuthority": true,
		"GetCompletedCaptureRecordingJob": true, "AuthorizeRecordingArtifactReplay": true,
	}
	files, err := filepath.Glob(filepath.Join("..", "..", "..", "db", "queries", "recording*.sql"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no queries: %v", err)
	}
	token := regexp.MustCompile(`(?:recording_jobs|jobs|render_jobs)\.lease_token\s*=\s*sqlc\.arg\(lease_token\)`)
	checked := 0
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		for _, statement := range strings.Split(string(data), "-- name: ")[1:] {
			name := strings.Fields(statement)[0]
			if !strings.Contains(statement, "sqlc.arg(lease_token)") || exempt[name] {
				continue
			}
			checked++
			if !token.MatchString(statement) {
				t.Errorf("%s in %s takes a lease and does not compare the job's token", name, filepath.Base(file))
			}
		}
	}
	if checked < 20 {
		t.Fatalf("checked only %d statements", checked)
	}
}

// registerWhile registers a process while tx still holds the worker's row, and commits tx once the registration waits.
func registerWhile(t *testing.T, pool *pgxpool.Pool, tx pgx.Tx, node string) recordingpipeline.CaptureProcess {
	t.Helper()
	registration, err := pool.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer registration.Release()
	var process recordingpipeline.CaptureProcess
	result := make(chan error, 1)
	input := recordingpipeline.CaptureProcessInput{WorkerID: workeridentity.ColocatedWorkerID(colocatedTestEnvironment, node), ProcessID: newCaptureRetryID(t)}
	go func() {
		var err error
		process, err = postgres.NewRecordingPipelineRepositoryWithQueriesAndTransactor(sqlc.New(registration), registration, nil).RegisterCaptureProcess(t.Context(), input)
		result <- err
	}()
	waitCaptureCompletionLock(t, pool, registration.Conn().PgConn().PID(), tx.Conn().PgConn().PID())
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	return process
}

func TestARegistrationWaitsForWhatHoldsItsWorker(t *testing.T) {
	pool := stoppedCompletionPool(t)
	begin := func(t *testing.T) colocatedScenario {
		t.Helper()
		s := newColocatedScenario(t)
		if err := s.tx.Commit(t.Context()); err != nil {
			t.Fatal(err)
		}
		tx, err := pool.Begin(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
		s.tx, s.queries = tx, sqlc.New(tx)
		return s
	}
	t.Run("a claim the dead process sent just before it died ends with it", func(t *testing.T) {
		s := begin(t)
		if ok, err := s.queries.LockRecordingFleetWorkerClaim(t.Context(), sqlc.LockRecordingFleetWorkerClaimParams{Role: "capture", ColocatedEnabled: true, LeaseOwner: s.worker}); err != nil || !ok {
			t.Fatalf("lock claim: ok=%v err=%v", ok, err)
		}
		s.wantClaim(t, s.worker, colocatedTestGrace)
		if process := registerWhile(t, pool, s.tx, s.node); process.EndedCaptures != 1 {
			t.Fatalf("registration after the claim = %+v", process)
		}
	})
	t.Run("of two processes that read the same number one gets it", func(t *testing.T) {
		s := begin(t)
		other := recordingpipeline.CaptureProcessInput{WorkerID: workeridentity.ColocatedWorkerID(colocatedTestEnvironment, s.node), ProcessID: newCaptureRetryID(t)}
		if process, err := postgres.NewRecordingPipelineRepositoryWithQueriesAndTransactor(s.queries, captureRetryTransaction{s.tx}, nil).RegisterCaptureProcess(t.Context(), other); err != nil || !process.Registered {
			t.Fatalf("first = %+v, %v", process, err)
		}
		if process := registerWhile(t, pool, s.tx, s.node); process.Registered || process.Number != 1 {
			t.Fatalf("second = %+v, want a refusal with number 1", process)
		}
	})
}
