package postgres_test

import (
	"context"
	"encoding/hex"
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
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordingobjects"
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
// exceptions make a lease or only read what a finished one left. One that writes must hold the job's row as well, or a
// lease could end, and its class be judged by what is stored, while the write is still on its way. Render objects are
// exempt from that: a restart ends only the leases of captures.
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
	writes := regexp.MustCompile(`(?m)^\s*(?:with \w+ as \(\s*)?(?:insert into|update|delete from) `)
	holds := regexp.MustCompile(`for (?:share|update) of (?:recording_)?jobs|update recording_jobs`)
	exemptFromHolding := map[string]bool{"InsertRecordingRenderInput": true, "FinalizeRecordingRenderObject": true, "CommitRecordingRenderObject": true}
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
			if writes.MatchString(statement) && !holds.MatchString(statement) && !exemptFromHolding[name] {
				t.Errorf("%s in %s writes under a lease and does not hold the job's row", name, filepath.Base(file))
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

// The dead process's last request stores the class's only piece while its replacement registers. The class has ended, so
// a recovery that did not see the piece would fail the recording for good.
func TestARestartSeesThePieceThatIsBeingStored(t *testing.T) {
	pool := stoppedCompletionPool(t)
	b := newCaptureBudget(t)
	node := "sfu-storing"
	workerID := workeridentity.ColocatedWorkerID(colocatedTestEnvironment, node)
	execCleanupFixture(t, b.tx, `insert into recording_colocated_capture_workers(environment,sfu_node,worker_id) values ($1,$2,$3)`, colocatedTestEnvironment, node, workerID.Bytes())
	execCleanupFixture(t, b.tx, `update recording_jobs set lease_owner=$2, lease_expires_at=now()+interval '5 minutes' where id=$1`, b.f.jobID.Bytes(), workerID.String())
	execCleanupFixture(t, b.tx, `set local session_replication_role = replica`)
	execCleanupFixture(t, b.tx, `update recording_job_attempt_authorities set lease_owner=$2, lease_expires_at=now()+interval '5 minutes' where job_id=$1`, b.f.jobID.Bytes(), workerID.String())
	execCleanupFixture(t, b.tx, `set local session_replication_role = origin`)
	execCleanupFixture(t, b.tx, `insert into recording_data_keys(recording_id,capture_epoch,tenant_id,episode_id,job_id,attempt_count,fencing_generation,key_handle,environment,envelope_digest,encryption_context_digest,ciphertext_blob)
		select recording_id,1,tenant_id,episode_id,id,1,1,gen_random_uuid(),'test',$2,$2,'key' from recording_jobs where id=$1`, b.f.jobID.Bytes(), b.f.digest)
	b.endClass(t)
	var allocationID string
	if err := b.tx.QueryRow(t.Context(), `select id::text from recording_bundle_allocations where job_id=$1 and state='allocated'`, b.f.jobID.Bytes()).Scan(&allocationID); err != nil {
		t.Fatal(err)
	}
	if err := b.tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}

	storing, err := pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = storing.Rollback(context.Background()) })
	objects := postgres.NewRecordingObjectRepository(sqlc.New(storing))
	allocation, err := objects.GetAllocation(t.Context(), allocationID)
	if err != nil {
		t.Fatal(err)
	}
	allocation.Authority.LeaseOwner, allocation.Authority.LeaseToken = workerID.String(), b.f.leaseToken
	allocation.Authority.LeaseExpiresAt = time.Now().Add(time.Minute)
	store := func(objects recordingobjects.Repository) error {
		_, err := objects.CommitAllocation(t.Context(), allocation, objectstorage.ObjectFacts{
			Object: objectstorage.Object{ETag: "etag", VersionID: "version"}, Metadata: map[string]string{"chalk-sha256": hex.EncodeToString(allocation.ExpectedChecksumSHA256)},
		}, b.f.digest, time.Now())
		return err
	}
	if err := store(objects); err != nil {
		t.Fatalf("store the piece: %v", err)
	}
	if process := registerWhile(t, pool, storing, node); process.EndedCaptures != 1 {
		t.Fatalf("registration after the piece = %+v", process)
	}

	if b.tx, err = pool.Begin(t.Context()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = b.tx.Rollback(context.Background()) })
	b.queries = sqlc.New(b.tx)
	b.repository = postgres.NewRecordingPipelineRepositoryWithQueriesAndTransactor(b.queries, captureRetryTransaction{b.tx}, nil)
	if job := b.recover(t); job.State != recordingpipeline.JobStatePending {
		t.Fatalf("a class with a stored piece must be left to finish: %+v", job)
	}
}
