package postgres_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

// These two queries read their whole table on every call until the indexes of 20261223100000: a cleanup claim while
// thousands of deletions wait for a later day, and a recorder's claim check among the workers of finished machines.
func TestCleanupClaimsAndClaimAuthorizationReadOnlyTheirOwnRows(t *testing.T) {
	tx, fixture := newAllocationCleanupFixture(t, false, "capture")
	t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	const others = 3000
	execCleanupFixture(t, tx, `insert into transcription_cleanup_jobs (id, tenant_id, recording_id, object_key, object_kind, due_at)
		select gen_random_uuid(), tenant_id, id, 'waiting/' || n, 'recording_source', now() + interval '1 day'
		from recordings, generate_series(1, $2) n where id = $1`, fixture.recordingID.Bytes(), others)
	execCleanupFixture(t, tx, `insert into recording_fleet_nodes (environment, role, provider_id, worker_id, node_name, region, release_id, image_digest,
			boot_generation, inventory_digest, state, revoked_at)
		select 'test', 'capture', 'finished-' || n, gen_random_uuid(), 'node-' || n, 'test', 'release', 'sha256:' || repeat('0', 64), 1,
			repeat('0', 64), 'revoked', now() from generate_series(1, $1) n`, others)
	execCleanupFixture(t, tx, `analyze transcription_cleanup_jobs`)
	execCleanupFixture(t, tx, `analyze recording_fleet_nodes`)
	queries := sqlc.New(tx)
	// pgx prepares the statements, so from the sixth call on Postgres may run the generic plan production runs.
	for call := 1; call <= 7; call++ {
		before := tableRowsRead(t, tx, "transcription_cleanup_jobs")
		now := pgtype.Timestamptz{Time: time.Now(), Valid: true}
		_, err := queries.ClaimTranscriptionCleanupJob(t.Context(), sqlc.ClaimTranscriptionCleanupJobParams{
			Now: now, LeaseOwner: pgtype.Text{String: "recording-source-cleanup", Valid: true}, LeaseTokenHash: make([]byte, 32),
			LeaseExpiresAt: pgtype.Timestamptz{Time: now.Time.Add(time.Minute), Valid: true},
		})
		if !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("claim %d with nothing due: %v", call, err)
		}
		if read := tableRowsRead(t, tx, "transcription_cleanup_jobs") - before; read > 50 {
			t.Fatalf("claim %d read %d cleanup jobs to find none due among %d", call, read, others)
		}
		before = tableRowsRead(t, tx, "recording_fleet_nodes")
		if _, err := queries.LockRecordingFleetWorkerClaim(t.Context(), sqlc.LockRecordingFleetWorkerClaimParams{
			Role: "capture", LeaseOwner: fixture.jobID.String(),
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("authorization %d of an unknown worker: %v", call, err)
		}
		if read := tableRowsRead(t, tx, "recording_fleet_nodes") - before; read > 50 {
			t.Fatalf("authorization %d read %d fleet nodes to look up one worker", call, read)
		}
	}
}

func tableRowsRead(t *testing.T, tx pgx.Tx, table string) int64 {
	t.Helper()
	var read int64
	if err := tx.QueryRow(t.Context(), `select pg_stat_get_xact_tuples_returned($1::regclass) + pg_stat_get_xact_tuples_fetched($1::regclass)`, table).Scan(&read); err != nil {
		t.Fatal(err)
	}
	return read
}
