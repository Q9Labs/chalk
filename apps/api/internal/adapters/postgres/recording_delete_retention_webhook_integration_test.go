package postgres_test

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func TestRecordingDeleteIgnoresFutureRetentionWhenPublishingWebhook(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	defer tx.Rollback(ctx)
	execCleanupFixture(t, tx, `update recording_jobs set state = 'succeeded', terminal_at = now(), lease_token = null, lease_owner = null, lease_expires_at = null where id = $1`, fixture.jobID.Bytes())
	execCleanupFixture(t, tx, `update recording_pipelines set state = 'committed' where recording_id = $1`, fixture.recordingID.Bytes())
	var tenant pgtype.UUID
	if err := tx.QueryRow(ctx, `select tenant_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	tenantID := utilities.IDFromBytes(tenant.Bytes)
	recordingPrefix := "tenants/" + tenantID.String() + "/recordings/" + fixture.recordingID.String() + "/"
	retentionKey := recordingPrefix + "render/1/recording_video/export.mp4"
	execCleanupFixture(t, tx, `insert into transcription_cleanup_jobs (id, tenant_id, recording_id, transcript_id, object_key, object_kind, due_at)
		values (gen_random_uuid(), $1, $2, null, $3, 'recording_source', now() + interval '1 day')`, tenant.Bytes, fixture.recordingID.Bytes(), retentionKey)
	execCleanupFixture(t, tx, `insert into webhook_endpoints (id, tenant_id, name, enabled, revision, current_target_revision, current_secret_ciphertext)
		values (gen_random_uuid(), $1, 'delete subscriber', true, 1, 1, '\x01')`, tenant.Bytes)
	execCleanupFixture(t, tx, `insert into webhook_endpoint_revisions (id, tenant_id, endpoint_id, revision, url_ciphertext, url_redacted, api_version, event_types)
		select gen_random_uuid(), tenant_id, id, 1, '\x01', 'https://subscriber.invalid', 1, array['recording.deleted'] from webhook_endpoints where tenant_id = $1`, tenant.Bytes)
	store := newRecordingDeleteObjectFake(retentionKey)
	objects := objectstorage.NewService(store)
	service := recordings.NewService(postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx}))
	if err := service.Delete(ctx, tenantID, fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("delete recording with future retention: %v", err)
	}
	execCleanupFixture(t, tx, `update recordings set deleted_at = now() - interval '1 hour' where id = $1`, fixture.recordingID.Bytes())
	var tombstoneDeletedAt time.Time
	if err := tx.QueryRow(ctx, `select deleted_at from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tombstoneDeletedAt); err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, tx, `update transcription_cleanup_jobs set due_at = now() - interval '1 minute' where recording_id = $1 and object_kind = 'recording_delete'`, fixture.recordingID.Bytes())
	if _, err := runRecordingDeleteCleanup(t, tx, objects); err != nil {
		t.Fatalf("run recording delete cleanup: %v", err)
	}
	var events, deliveries int
	var body string
	if err := tx.QueryRow(ctx, `select count(distinct event.id), count(delivery.id), coalesce(max(convert_from(event.body, 'UTF8')), '')
		from webhook_events event left join webhook_deliveries delivery on delivery.event_id = event.id
		where event.tenant_id = $1 and event.event_name = 'recording.deleted'`, tenant.Bytes).Scan(&events, &deliveries, &body); err != nil {
		t.Fatal(err)
	}
	if events != 1 || deliveries != 1 {
		t.Fatalf("recording.deleted events/deliveries = %d/%d, want exactly one", events, deliveries)
	}
	var payload struct {
		Data struct {
			Object struct {
				DeletedAt string `json:"deleted_at"`
			} `json:"object"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(body), &payload); err != nil {
		t.Fatalf("decode recording.deleted body: %v", err)
	}
	wantDeletedAt := tombstoneDeletedAt.UTC().Truncate(time.Millisecond).Format("2006-01-02T15:04:05.000Z")
	if payload.Data.Object.DeletedAt != wantDeletedAt {
		t.Fatalf("webhook deleted_at = %q, want tombstone deleted_at %q", payload.Data.Object.DeletedAt, wantDeletedAt)
	}
}
