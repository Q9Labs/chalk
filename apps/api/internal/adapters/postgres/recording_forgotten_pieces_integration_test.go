package postgres_test

import (
	"context"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

// A piece's three records go a week after its file, and not before. Everything else about the recording stays.
func TestForgetDeletedPiecesWaitsForTheFile(t *testing.T) {
	for _, scenario := range []struct {
		name     string
		files    string
		forgets  bool
		leftJobs int
	}{
		{"files gone for a week", `state='completed', verified_at=now()-interval '8 days'`, true, 0},
		{"files gone for a day", `state='completed', verified_at=now()-interval '1 day'`, false, 2},
		{"files still there", `state='pending'`, false, 2},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			ctx := context.Background()
			tx, f, key := newTerminalCaptureCleanupFixture(t)
			defer func() { _ = tx.Rollback(ctx) }()
			execCleanupFixture(t, tx, `insert into recording_bundles(id,tenant_id,recording_id,capture_job_id,allocation_id,sequence_number,fencing_generation,object_key,content_type,codec,byte_size,checksum,monotonic_start_millis,monotonic_end_millis,media_start_millis,media_end_millis)
				select gen_random_uuid(),tenant_id,recording_id,job_id,id,0,1,object_key,content_type,codec,1,$2,0,1000,0,1000 from recording_bundle_allocations where recording_id=$1 and state='committed'`, f.recordingID.Bytes(), f.digest)
			// The failed capture queues the deletion of its files, the way production does.
			if _, err := sqlc.New(tx).RecoverExpiredRecordingJobs(ctx, 7200); err != nil {
				t.Fatal(err)
			}
			execCleanupFixture(t, tx, `update recording_jobs set state='terminal_failure', terminal_at=now(), lease_token=null, lease_owner=null, lease_expires_at=null where id=$1 and state<>'terminal_failure'`, f.jobID.Bytes())
			execCleanupFixture(t, tx, `update transcription_cleanup_jobs set `+scenario.files+` where recording_id=$1`, f.recordingID.Bytes())
			count := func(query string) int {
				t.Helper()
				var rows int
				if err := tx.QueryRow(ctx, query, f.recordingID.Bytes()).Scan(&rows); err != nil {
					t.Fatal(err)
				}
				return rows
			}
			pieceJobs := `select count(*) from transcription_cleanup_jobs where recording_id=$1 and object_key like '%/bundles/%'`
			otherJobs := `select count(*) from transcription_cleanup_jobs where recording_id=$1 and object_key not like '%/bundles/%'`
			before := count(otherJobs)
			if got := count(pieceJobs); got != 2 {
				t.Fatalf("queued piece deletions = %d, want the committed and the allocated piece", got)
			}

			if _, err := postgres.NewTranscriptRepositoryWithPool(sqlc.New(tx), tx).ForgetDeletedPieces(ctx, 1000); err != nil {
				t.Fatal(err)
			}

			bundles, allocations := 1, 2
			if scenario.forgets {
				bundles, allocations = 0, 0
			}
			if got := count(`select count(*) from recording_bundles where recording_id=$1`); got != bundles {
				t.Errorf("bundles = %d, want %d", got, bundles)
			}
			if got := count(`select count(*) from recording_bundle_allocations where recording_id=$1`); got != allocations {
				t.Errorf("allocations = %d, want %d", got, allocations)
			}
			if got := count(pieceJobs); got != scenario.leftJobs {
				t.Errorf("piece deletions = %d, want %d", got, scenario.leftJobs)
			}
			if got := count(otherJobs); got != before {
				t.Errorf("other deletions = %d, want %d", got, before)
			}
			if got := count(`select count(*) from recordings where id=$1`); got != 1 {
				t.Errorf("recordings = %d, want 1", got)
			}
			if !scenario.forgets {
				err := pgx.BeginFunc(ctx, tx, func(attempt pgx.Tx) error {
					_, err := attempt.Exec(ctx, `delete from recording_bundle_allocations where recording_id=$1 and object_key<>$2`, f.recordingID.Bytes(), key)
					return err
				})
				if err == nil {
					t.Error("the database let go of a piece whose file is not gone")
				}
			}
		})
	}
}
