package postgres_test

import (
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func TestRecordingDeleteRemovesLegacyObjectsUnderRecordingPrefix(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixtureWithMode(t, false, "render", "on_demand", false)
	defer tx.Rollback(ctx)
	execCleanupFixture(t, tx, `update recording_jobs set state = 'succeeded', terminal_at = now(), lease_token = null, lease_owner = null, lease_expires_at = null where id = $1`, fixture.jobID.Bytes())
	execCleanupFixture(t, tx, `update recording_pipelines set state = 'committed' where recording_id = $1`, fixture.recordingID.Bytes())
	var tenant [16]byte
	if err := tx.QueryRow(ctx, `select tenant_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	tenantID := utilities.IDFromBytes(tenant)
	recordingPrefix := "tenants/" + tenantID.String() + "/recordings/" + fixture.recordingID.String() + "/"
	legacyKeys := []string{
		recordingPrefix + "presentation/0/legacy/timeline.json",
		recordingPrefix + "presentation/0/legacy/assets/image.png",
		recordingPrefix + "capture/0/bundles/0/legacy.bundle",
	}
	otherRecordingID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	otherKey := "tenants/" + tenantID.String() + "/recordings/" + otherRecordingID.String() + "/presentation/0/legacy/timeline.json"
	store := newRecordingDeleteObjectFake(append(legacyKeys, otherKey)...)
	service := recordings.NewService(postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx}))
	if err := service.Delete(ctx, tenantID, fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("delete recording with legacy objects: %v", err)
	}
	execCleanupFixture(t, tx, `update transcription_cleanup_jobs set due_at = now() - interval '1 minute' where recording_id = $1 and object_kind = 'recording_delete'`, fixture.recordingID.Bytes())
	if _, err := runRecordingDeleteCleanup(t, tx, objectstorage.NewService(store)); err != nil {
		t.Fatalf("run recording delete cleanup: %v", err)
	}
	for _, key := range legacyKeys {
		if _, ok := store.objects[key]; ok {
			t.Fatalf("legacy object %q remained after recording deletion; deleted=%v", key, store.deleted)
		}
	}
	if _, ok := store.objects[otherKey]; !ok {
		t.Fatalf("other recording object %q was deleted", otherKey)
	}
}
