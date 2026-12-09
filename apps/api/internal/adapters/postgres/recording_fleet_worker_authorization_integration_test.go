package postgres_test

import (
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

func TestOnlyARevokedRowCountsAsARevokedWorker(t *testing.T) {
	s := newColocatedScenario(t)
	params := func(worker utilities.ID) sqlc.RecordingFleetWorkerRevokedParams {
		return sqlc.RecordingFleetWorkerRevokedParams{Environment: colocatedTestEnvironment, Role: "capture", WorkerID: cleanupUUID(worker)}
	}
	revoked := func(worker utilities.ID) bool {
		got, err := s.queries.RecordingFleetWorkerRevoked(t.Context(), params(worker))
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	registered := workeridentity.ColocatedWorkerID(colocatedTestEnvironment, s.node)
	if revoked(registered) {
		t.Error("an active registration is not revoked")
	}
	// Stale readiness refuses a claim while the binding is intact: still not revoked.
	s.reportWorker(t, "now()-interval '10 minutes'", true)
	if claim, _ := func() (bool, bool) {
		row, err := s.queries.AuthorizeRecordingFleetWorkerClaim(t.Context(), sqlc.AuthorizeRecordingFleetWorkerClaimParams{
			Environment: colocatedTestEnvironment, Role: "capture", ColocatedEnabled: true, WorkerID: cleanupUUID(registered),
		})
		if err != nil {
			t.Fatal(err)
		}
		return row.Authorized, row.AdmissionClosed
	}(); claim || revoked(registered) {
		t.Errorf("stale readiness must refuse the claim without revoking the worker: claim=%v revoked=%v", claim, revoked(registered))
	}
	unknown, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	if revoked(unknown) {
		t.Error("a worker with no row may be waiting for its bootstrap to activate, so it is not revoked")
	}
	execCleanupFixture(t, s.tx, `update recording_colocated_capture_workers set state='revoked', ready=false, admission_open=false, ready_capacity=0, revoked_at=now() where sfu_node=$1`, s.node)
	if !revoked(registered) {
		t.Error("a binding marked revoked is revoked")
	}
}
