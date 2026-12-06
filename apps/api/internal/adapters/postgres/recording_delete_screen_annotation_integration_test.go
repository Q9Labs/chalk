package postgres_test

import (
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func TestRecordingDeleteErasesScreenAnnotations(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	defer tx.Rollback(ctx)
	execCleanupFixture(t, tx, `update recording_jobs set state = 'succeeded', terminal_at = now(), lease_token = null, lease_owner = null, lease_expires_at = null where id = $1`, fixture.jobID.Bytes())
	execCleanupFixture(t, tx, `update recording_pipelines set state = 'committed' where recording_id = $1`, fixture.recordingID.Bytes())
	var tenant, space, episode pgtype.UUID
	if err := tx.QueryRow(ctx, `select tenant_id, space_id, episode_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant, &space, &episode); err != nil {
		t.Fatal(err)
	}
	layerID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, tx, `insert into recording_screen_annotation_layers (
		tenant_id, space_id, episode_id, recording_id, capture_epoch, layer_id,
		publication_id, sharer_generation, layer, initial_at_ms, initial_revision, initial_paused, initial_marks
	) values ($1, $2, $3, $4, $5, $6, 'screen', 1, '{"kind":"screen"}'::jsonb, 10, 0, false, '[{"pen":"secret drawing"}]'::jsonb)`,
		tenant.Bytes, space.Bytes, episode.Bytes, fixture.recordingID.Bytes(), fixture.captureEpoch, layerID.Bytes())
	execCleanupFixture(t, tx, `insert into recording_screen_annotation_changes (
		tenant_id, space_id, episode_id, recording_id, capture_epoch, layer_id, revision, at_ms, change
	) values ($1, $2, $3, $4, $5, $6, 1, 20, '{"stroke":"secret edit history"}'::jsonb)`,
		tenant.Bytes, space.Bytes, episode.Bytes, fixture.recordingID.Bytes(), fixture.captureEpoch, layerID.Bytes())
	var before int
	if err := tx.QueryRow(ctx, `select (select count(*) from recording_screen_annotation_layers where recording_id = $1) + (select count(*) from recording_screen_annotation_changes where recording_id = $1) + (select count(*) from recording_screen_annotation_budgets where recording_id = $1)`, fixture.recordingID.Bytes()).Scan(&before); err != nil {
		t.Fatal(err)
	}
	if before != 3 {
		t.Fatalf("annotation fixture rows before delete = %d, want layer, change, and budget", before)
	}

	service := recordings.NewService(postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx}))
	if err := service.Delete(ctx, utilities.IDFromBytes(tenant.Bytes), fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("delete annotated recording: %v", err)
	}

	var layers, changes, budgets int
	if err := tx.QueryRow(ctx, `select
		(select count(*) from recording_screen_annotation_layers where recording_id = $1),
		(select count(*) from recording_screen_annotation_changes where recording_id = $1),
		(select count(*) from recording_screen_annotation_budgets where recording_id = $1)`, fixture.recordingID.Bytes()).Scan(&layers, &changes, &budgets); err != nil {
		t.Fatal(err)
	}
	if layers != 0 || changes != 0 || budgets != 0 {
		t.Fatalf("screen annotation rows after delete = layers:%d changes:%d budgets:%d, want none", layers, changes, budgets)
	}
}
