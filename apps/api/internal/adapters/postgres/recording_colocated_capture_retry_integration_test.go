package postgres_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// A capture attempt on the colocated worker ends when its node dies, its process dies or it
// reports a failure. The worker beside the node retries it while the fleet waits, until three of its
// attempts failed within ten minutes; then the fleet takes the next attempt at once, whatever the
// worker's health, so a worker that reports ready but cannot capture does not keep the class. A node
// that stops reporting hands its failed capture to the fleet straight away.
func TestColocatedCaptureRetriesOnItsWorkerThenGoesToFleet(t *testing.T) {
	failColocated := func(t *testing.T, s colocatedScenario, times int) {
		t.Helper()
		for range times {
			claimed, err := s.claim(t, s.worker, colocatedTestGrace)
			if err != nil {
				t.Fatalf("colocated claim: %v", err)
			}
			s.failAttempt(t, claimed, s.worker)
		}
	}
	t.Run("worker still reports ready: it retries and the fleet waits", func(t *testing.T) {
		s := newColocatedScenario(t)
		failColocated(t, s, 1)
		s.wantNoClaim(t, fleetTestWorker, colocatedTestGrace)
		s.wantClaim(t, s.worker, colocatedTestGrace)
	})
	t.Run("three failures within ten minutes: the fleet takes the next without waiting for the grace", func(t *testing.T) {
		s := newColocatedScenario(t)
		failColocated(t, s, 3)
		s.wantNoClaim(t, s.worker, colocatedTestGrace)
		s.wantClaim(t, fleetTestWorker, colocatedTestGrace)
	})
	failuresAge := func(t *testing.T, s colocatedScenario) {
		t.Helper()
		execCleanupFixture(t, s.tx, `update recording_job_attempt_failures set failed_at=failed_at-interval '11 minutes' where job_id=$1`, s.fixture.jobID.Bytes())
	}
	t.Run("three failures spread over a long class: it stays on its node", func(t *testing.T) {
		s := newColocatedScenario(t)
		failColocated(t, s, 2)
		failuresAge(t, s)
		failColocated(t, s, 2)
		s.wantNoClaim(t, fleetTestWorker, colocatedTestGrace)
		s.wantClaim(t, s.worker, colocatedTestGrace)
	})
	t.Run("no fleet worker came for ten minutes: the node tries again", func(t *testing.T) {
		s := newColocatedScenario(t)
		failColocated(t, s, 3)
		s.wantNoClaim(t, s.worker, colocatedTestGrace)
		failuresAge(t, s)
		s.wantClaim(t, s.worker, colocatedTestGrace)
	})
	t.Run("failures on the call's earlier node do not count against this one", func(t *testing.T) {
		s := newColocatedScenario(t)
		failColocated(t, s, 3)
		execCleanupFixture(t, s.tx, `with earlier as (
			insert into recording_colocated_capture_workers(environment,sfu_node,worker_id) values ($2,$3,gen_random_uuid()) returning worker_id
		) update recording_job_attempt_failures set lease_owner=earlier.worker_id::text from earlier where job_id=$1`, s.fixture.jobID.Bytes(), colocatedTestEnvironment, s.node+"-earlier")
		s.wantClaim(t, s.worker, colocatedTestGrace)
	})
	t.Run("node died: reports stopped and the fleet takes it", func(t *testing.T) {
		s := newColocatedScenario(t)
		failColocated(t, s, 1)
		s.reportWorker(t, "now()-interval '2 minutes'", true)
		s.wantClaim(t, fleetTestWorker, colocatedTestGrace)
	})
	t.Run("a failed attempt counts as fleet demand only once the colocated retries are spent", func(t *testing.T) {
		s := newColocatedScenario(t)
		demand := func() int32 {
			row, err := s.queries.GetRecordingFleetDemand(t.Context(), sqlc.GetRecordingFleetDemandParams{
				Role: "capture", ObservedAt: pgtype.Timestamptz{Time: time.Now(), Valid: true},
				ColocatedGraceSeconds: colocatedTestGrace, OwnCapture: true, RecordingCap: 100,
			})
			if err != nil {
				t.Fatal(err)
			}
			return row.QueuedJobs
		}
		held := demand()
		failColocated(t, s, 1)
		if after := demand(); after != held {
			t.Errorf("queued jobs %d→%d: a capture the colocated worker will retry must not start a fleet Droplet", held, after)
		}
		failColocated(t, s, 2)
		if after := demand(); after != held+1 {
			t.Errorf("queued jobs %d→%d: a capture whose colocated retries are spent must count for the fleet", held, after)
		}
	})
	t.Run("a repeat failure on the fleet leaves the retries with the fleet", func(t *testing.T) {
		s := newColocatedScenario(t)
		failColocated(t, s, 3)
		claimed, err := s.claim(t, fleetTestWorker, colocatedTestGrace)
		if err != nil {
			t.Fatalf("fleet claim: %v", err)
		}
		s.failAttempt(t, claimed, fleetTestWorker)
		s.wantNoClaim(t, s.worker, colocatedTestGrace)
		s.wantClaim(t, fleetTestWorker, colocatedTestGrace)
	})
}

// operatorSQL reads one of the operator's psql scripts in db/operator with its psql variables bound, so the test runs
// exactly the statement the rollback runbook gives.
func operatorSQL(t *testing.T, name string) string {
	t.Helper()
	text, err := os.ReadFile(filepath.Join("..", "..", "..", "db", "operator", name))
	if err != nil {
		t.Fatal(err)
	}
	return strings.NewReplacer(":'environment'", "$1", ":'node'", "$2").Replace(string(text))
}

func TestRevokingTheColocatedWorkerRowIsALiveRollbackToTheFleet(t *testing.T) {
	s := newColocatedScenario(t)
	workerID := cleanupUUID(workeridentity.ColocatedWorkerID(colocatedTestEnvironment, s.node))
	revoked := func() (authorized, revoked bool) {
		authorized, err := s.queries.AuthorizeRecordingFleetWorker(t.Context(), sqlc.AuthorizeRecordingFleetWorkerParams{Environment: colocatedTestEnvironment, Role: "capture", WorkerID: workerID})
		if err != nil {
			t.Fatal(err)
		}
		revoked, err = s.queries.RecordingFleetWorkerRevoked(t.Context(), sqlc.RecordingFleetWorkerRevokedParams{Environment: colocatedTestEnvironment, Role: "capture", WorkerID: workerID})
		if err != nil {
			t.Fatal(err)
		}
		return authorized, revoked
	}
	run := func(name string) int {
		t.Helper()
		rows, err := s.tx.Query(t.Context(), operatorSQL(t, name), colocatedTestEnvironment, s.node)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		count := 0
		for rows.Next() {
			count++
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		return count
	}

	// The worker holds the capture when the operator revokes it.
	claimed, err := s.claim(t, s.worker, colocatedTestGrace)
	if err != nil {
		t.Fatalf("colocated claim: %v", err)
	}
	if rows := run("revoke-colocated-capture-worker.sql"); rows != 1 {
		t.Fatalf("revoke printed %d rows, want the node's one", rows)
	}
	if authorized, isRevoked := revoked(); authorized || !isRevoked {
		t.Fatalf("after the revoke the worker is authorized=%v revoked=%v; want it stopped for good at its next request", authorized, isRevoked)
	}
	// The claim transaction locks the worker's registration first, and a revoked one may not claim.
	if ok, err := s.queries.LockRecordingFleetWorkerClaim(t.Context(), sqlc.LockRecordingFleetWorkerClaimParams{Role: "capture", ColocatedEnabled: true, LeaseOwner: s.worker}); err != nil || ok {
		t.Fatalf("a revoked worker passes the claim lock: %v %v", ok, err)
	}
	// Its lease lapses and the attempt ends: the fleet takes the capture at once, inside the grace.
	s.failAttempt(t, claimed, s.worker)
	s.wantClaim(t, fleetTestWorker, colocatedTestGrace)

	// An API start registers every node again and must leave the revocation in place.
	if err := s.queries.EnsureRecordingColocatedCaptureWorker(t.Context(), sqlc.EnsureRecordingColocatedCaptureWorkerParams{
		Environment: colocatedTestEnvironment, SfuNode: s.node, WorkerID: workerID,
	}); err != nil {
		t.Fatal(err)
	}
	if authorized, _ := revoked(); authorized {
		t.Fatal("an API start reactivated a revoked colocated worker")
	}
	if rows := run("revoke-colocated-capture-worker.sql"); rows != 1 {
		t.Fatalf("revoking twice printed %d rows, want 1", rows)
	}

	if rows := run("restore-colocated-capture-worker.sql"); rows != 1 {
		t.Fatalf("restore printed %d rows, want the node's one", rows)
	}
	if authorized, isRevoked := revoked(); !authorized || isRevoked {
		t.Fatalf("after the restore the worker is authorized=%v revoked=%v", authorized, isRevoked)
	}
	// Restarted, the worker reports ready and may claim its node's captures again.
	s.reportWorker(t, "now()", true)
	if ok, err := s.queries.LockRecordingFleetWorkerClaim(t.Context(), sqlc.LockRecordingFleetWorkerClaimParams{Role: "capture", ColocatedEnabled: true, LeaseOwner: s.worker}); err != nil || !ok {
		t.Fatalf("a restored worker fails the claim lock: %v %v", ok, err)
	}
}
