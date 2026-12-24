package postgres_test

import (
	"context"
	"encoding/hex"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type budgetObjects struct{ digest []byte }

func (o budgetObjects) InspectObject(_ context.Context, key string) (objectstorage.ObjectFacts, error) {
	return objectstorage.ObjectFacts{Object: objectstorage.Object{Key: key, Size: 1}, Metadata: map[string]string{"chalk-sha256": hex.EncodeToString(o.digest)}}, nil
}

// Earlier releases ended a capture on its tenth attempt, whatever it had stored. Such a recording can still be saved.
func TestCompletionRecoveryAcceptsACaptureLostToItsAttemptLimit(t *testing.T) {
	for _, scenario := range []struct {
		name   string
		codec  string
		change string
		accept bool
	}{
		{name: "class over and media stored", codec: "opus", accept: true},
		{name: "host pressed stop and Sync still waits", codec: "opus", change: `update sync_recordings set status='stopping', completed_at=null where recording_id=$1`, accept: true},
		{name: "class still running", codec: "opus", change: `update recording_pipelines set stop_requested_at=null, stop_operation_id=null where recording_id=$1`},
		{name: "source about to be deleted", codec: "opus", change: `update recording_jobs set terminal_at=now()-interval '31 days' where recording_id=$1`},
		{name: "only gaps stored", codec: "gap"},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			b := newCaptureBudget(t)
			b.store(t, scenario.codec)
			endings["reported failure"](t, b)
			b.spendWithoutMedia(t, endings["reported failure"], budgetAttemptLimit-2)
			b.claimMedia(t)
			execCleanupFixture(t, b.tx, `update recording_jobs set state='terminal_failure', terminal_at=now(), error_code='capture_attempt_failed', lease_token=null, lease_owner=null, lease_expires_at=null where id=$1`, b.f.jobID.Bytes())
			execCleanupFixture(t, b.tx, `update recording_pipelines set state='terminal_failure' where recording_id=$1`, b.f.recordingID.Bytes())
			execCleanupFixture(t, b.tx, `update recording_reservations set state='released' where recording_id=$1`, b.f.recordingID.Bytes())
			b.endClass(t)
			if scenario.change != "" {
				execCleanupFixture(t, b.tx, scenario.change, b.f.recordingID.Bytes())
			}
			var tenantID pgtype.UUID
			if err := b.tx.QueryRow(t.Context(), `select tenant_id from recordings where id=$1`, b.f.recordingID.Bytes()).Scan(&tenantID); err != nil {
				t.Fatal(err)
			}
			requestID, err := utilities.NewID()
			if err != nil {
				t.Fatal(err)
			}
			err = b.repository.RequestCompletionRecovery(t.Context(), recordingpipeline.CompletionRecoveryInput{
				TenantID: utilities.IDFromBytes(tenantID.Bytes), RecordingID: b.f.recordingID, RequestID: requestID, Operator: "test", Reason: "lost to the attempt limit",
			}, budgetObjects{digest: b.f.digest})
			if !scenario.accept {
				if !errors.Is(err, recordingpipeline.ErrCompletionRecoveryUnavailable) {
					t.Fatalf("recovery must be refused: %v", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("recovery refused a capture that can be saved: %v", err)
			}
			b.finish(t, 1)
			if recording, _, _ := b.states(t); recording == "failed" {
				t.Fatal("the saved recording still reads failed")
			}
		})
	}
}
