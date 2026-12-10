package postgres_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

// The recorder fleet controller asks for demand every 2 s per role. Finished jobs pile up forever, so the query must
// read only live ones: before recording_jobs_live_kind_idx it fetched every capture job ever created on each call.
func TestRecordingFleetDemandReadsOnlyLiveJobs(t *testing.T) {
	tx, fixture := newAllocationCleanupFixture(t, false, "capture")
	// Release the connection before the fixture's pool closes, or a failure hangs the package.
	t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	const finished = 2000
	execCleanupFixture(t, tx, `
		with finished as (
			insert into recordings (id, tenant_id, space_id, episode_id, status, storage_provider)
			select gen_random_uuid(), tenant_id, space_id, episode_id, 'completed', 'r2'
			from recordings, generate_series(1, $2) where id = $1
			returning id, tenant_id, episode_id
		)
		insert into recording_jobs (id, tenant_id, episode_id, recording_id, kind, idempotency_key,
			payload_schema_version, state, available_at, attempt_count, attempt_limit, fencing_generation)
		select gen_random_uuid(), tenant_id, episode_id, id, kind, 'finished-' || kind || '-' || id::text, 1, 'succeeded', now(), 1, 3, 1
		from finished cross join (values ('capture'), ('transcription')) as kinds(kind)`, fixture.recordingID.Bytes(), finished)
	execCleanupFixture(t, tx, `analyze recording_jobs`)
	queries := sqlc.New(tx)
	// pgx prepares the statement, so from the sixth call on Postgres may run the generic plan production runs.
	for call := 1; call <= 7; call++ {
		before := recordingJobsFetched(t, tx)
		row, err := queries.GetRecordingFleetDemand(t.Context(), sqlc.GetRecordingFleetDemandParams{
			Role: "capture", ObservedAt: pgtype.Timestamptz{Time: time.Now(), Valid: true}, OwnCapture: true, RecordingCap: 100,
		})
		if err != nil {
			t.Fatal(err)
		}
		if row.SlotDemand < 1 {
			t.Fatalf("call %d lost the leased capture: slot demand %d", call, row.SlotDemand)
		}
		if fetched := recordingJobsFetched(t, tx) - before; fetched > 50 {
			t.Fatalf("call %d fetched %d recording_jobs rows for one live job among %d finished ones", call, fetched, 2*finished)
		}
	}
}

func recordingJobsFetched(t *testing.T, tx pgx.Tx) int64 {
	t.Helper()
	var fetched int64
	if err := tx.QueryRow(t.Context(), `select pg_stat_get_xact_tuples_fetched('recording_jobs'::regclass)`).Scan(&fetched); err != nil {
		t.Fatal(err)
	}
	return fetched
}

// The API prepares transcription in-process, so a queued transcription job
// asks the render fleet for nothing while a queued render job still does.
func TestRecordingFleetRenderDemandExcludesTranscription(t *testing.T) {
	tx, fixture := newAllocationCleanupFixture(t, false, "capture")
	t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	queued := func(kinds ...string) int32 {
		t.Helper()
		for _, kind := range kinds {
			execCleanupFixture(t, tx, `
				insert into recording_jobs (id, tenant_id, episode_id, recording_id, kind, idempotency_key,
					payload_schema_version, state, available_at, attempt_count, attempt_limit, fencing_generation)
				select gen_random_uuid(), tenant_id, episode_id, id, $2, 'demand-' || $2 || '-' || id::text, 1, 'pending', now(), 0, 3, 1
				from recordings where id = $1`, fixture.recordingID.Bytes(), kind)
		}
		row, err := sqlc.New(tx).GetRecordingFleetDemand(t.Context(), sqlc.GetRecordingFleetDemandParams{
			Role: "render", ObservedAt: pgtype.Timestamptz{Time: time.Now(), Valid: true}, RecordingCap: 100,
		})
		if err != nil {
			t.Fatal(err)
		}
		return row.QueuedJobs
	}
	if got := queued("transcription"); got != 0 {
		t.Fatalf("render demand counted %d queued jobs for a transcription job", got)
	}
	if got := queued("render"); got != 1 {
		t.Fatalf("render demand counted %d queued jobs, want the render job alone", got)
	}
}
