package postgres_test

import (
	"context"
	"crypto/sha256"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/tenantpurge"
)

const (
	turnPage = `update sync_presenting_documents set page=page+1 where episode_id=$1`
	writeOn  = `update sync_document_annotation_layers set revision=revision+1, last_change='{"kind":"clear"}' where episode_id=$1`
	takeDown = `delete from sync_presenting_documents where episode_id=$1`
	dropPage = `delete from sync_document_annotation_layers where episode_id=$1`
)

// committedCall is a class whose Recording captures, in a database where other transactions can hold its locks.
type committedCall struct {
	*momentCall
	pool *pgxpool.Pool
}

func newCommittedCall(t *testing.T, pool *pgxpool.Pool) *committedCall {
	t.Helper()
	call := &committedCall{momentCall: newMomentCall(t), pool: pool}
	call.open(t, "first")
	call.attempt(t)
	call.key(t)
	if err := call.tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	return call
}

func (c *committedCall) begin(t *testing.T) pgx.Tx {
	t.Helper()
	tx, err := c.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	return tx
}

// hold takes a lock in another transaction until the subtest ends.
func (c *committedCall) hold(t *testing.T, lock string, arguments ...any) {
	t.Helper()
	execCleanupFixture(t, c.begin(t), lock, arguments...)
}

func (c *committedCall) holdRecording(t *testing.T) {
	t.Helper()
	c.hold(t, `select 1 from recordings where id=$1 for update`, c.RecordingID.Bytes())
}

// live commits changes with the bounds of a Sync transaction, and returns how long the commit took.
func (c *committedCall) live(t *testing.T, statements ...string) time.Duration {
	t.Helper()
	tx := c.begin(t)
	execCleanupFixture(t, tx, `select set_config('lock_timeout','750ms',true), set_config('statement_timeout','2s',true)`)
	for _, statement := range statements {
		execCleanupFixture(t, tx, statement, c.EpisodeID.Bytes())
	}
	started := time.Now()
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatalf("the live change was rolled back: %v", err)
	}
	return time.Since(started)
}

func (c *committedCall) count(t *testing.T, query string) (count int) {
	t.Helper()
	if err := c.pool.QueryRow(t.Context(), query, c.RecordingID.Bytes()).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

func (c *committedCall) savedRows(t *testing.T) int {
	t.Helper()
	return c.count(t, `select (select count(*) from recording_presented_files where recording_id=$1)+(select count(*) from recording_moments where recording_id=$1)`)
}

// takeMisses returns the misses saved since the last call.
func (c *committedCall) takeMisses(t *testing.T) []string {
	t.Helper()
	rows, err := c.pool.Query(t.Context(), `with taken as (delete from recording_capture_misses where recording_id=$1 returning id, source||' '||error_code as miss) select miss from taken order by id`, c.RecordingID.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	misses, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	return misses
}

func (c *committedCall) wantMisses(t *testing.T, want ...string) {
	t.Helper()
	if misses := c.takeMisses(t); !slices.Equal(misses, want) {
		t.Errorf("misses %q, want %q", misses, want)
	}
}

func TestLiveChangesSurviveAFailedRecordingSave(t *testing.T) {
	pool := stoppedCompletionPool(t)
	call := newCommittedCall(t, pool)
	// A held lock is waited for once in a transaction, for 200 ms.
	const oneWait = 390 * time.Millisecond

	t.Run("reserving a piece does not hold up the call", func(t *testing.T) {
		digest := sha256.Sum256([]byte("held media key"))
		reserving := call.begin(t)
		if _, err := sqlc.New(reserving).ReserveRecordingBundleAllocation(t.Context(), sqlc.ReserveRecordingBundleAllocationParams{
			RecordingID: cleanupUUID(call.RecordingID), TenantID: cleanupUUID(call.TenantID), EpisodeID: cleanupUUID(call.EpisodeID), JobID: cleanupUUID(call.lease.JobID),
			AllocationID: cleanupUUID(newCaptureRetryID(t)), ObjectHandle: cleanupUUID(newCaptureRetryID(t)), ReservationRequestID: cleanupUUID(newCaptureRetryID(t)),
			AttemptCount: int32(call.lease.AttemptCount), FencingGeneration: call.lease.FencingGeneration, CaptureEpoch: call.lease.CaptureEpoch,
			EnvelopeDigest: call.lease.EnvelopeDigest, EncryptionContextDigest: digest[:], LeaseToken: pgtype.Text{String: call.lease.LeaseToken, Valid: true},
			LeaseOwner: pgtype.Text{String: call.lease.LeaseOwner, Valid: true}, LeaseExpiresAt: pgtype.Timestamptz{Time: call.ready.Authority.LeaseExpiresAt, Valid: true},
		}); err != nil {
			t.Fatal(err)
		}
		before := call.savedRows(t)
		call.live(t, turnPage, writeOn)
		if saved := call.savedRows(t) - before; saved != 2 {
			t.Errorf("saved %d changes, want 2", saved)
		}
		call.wantMisses(t)
	})

	t.Run("held lock", func(t *testing.T) {
		call.holdRecording(t)
		before := call.savedRows(t)
		if took := call.live(t, turnPage, writeOn); took > oneWait {
			t.Errorf("the commit took %s, want one wait", took)
		}
		if saved := call.savedRows(t) - before; saved != 0 {
			t.Errorf("saved %d changes after the failure, want none", saved)
		}
		call.wantMisses(t, "presented_file 55P03")
	})

	t.Run("held turn", func(t *testing.T) {
		call.hold(t, `select pg_advisory_xact_lock(hashtextextended(concat_ws(':','recording-presented-files',$1::uuid,$2::uuid),0))`, call.TenantID.Bytes(), call.EpisodeID.Bytes())
		if took := call.live(t, writeOn, turnPage); took > oneWait {
			t.Errorf("the commit took %s, want one wait", took)
		}
		call.wantMisses(t, "page_marks 55P03")
	})

	t.Run("the next transaction saves again", func(t *testing.T) {
		before := call.savedRows(t)
		call.live(t, turnPage, writeOn)
		if saved := call.savedRows(t) - before; saved != 2 {
			t.Errorf("saved %d changes, want 2", saved)
		}
		call.wantMisses(t)
	})

	t.Run("insert error", func(t *testing.T) {
		exec := func(sql string) {
			t.Helper()
			if _, err := pool.Exec(t.Context(), sql); err != nil {
				t.Fatal(err)
			}
		}
		exec(`alter table recording_moments add constraint refuse_cards check (kind<>'card') not valid`)
		insertCard := `insert into sync_agent_cards(tenant_id,space_id,episode_id,card_id,revision,revision_count,sender_participant_id,payload,created_at,updated_at)
			select tenant_id,space_id,episode_id,'quiz',1,1,id,'{"title":"Quiz","audience":null}',now(),now() from participants where episode_id=$1 limit 1`
		call.live(t, insertCard, turnPage)
		exec(`alter table recording_moments drop constraint refuse_cards`)
		if cards := call.count(t, `select count(*) from sync_agent_cards card join recordings recording using (episode_id) where recording.id=$1`); cards != 1 {
			t.Errorf("%d cards are up, want 1", cards)
		}
		call.wantMisses(t, "card 23514")
	})

	t.Run("miss that cannot be saved", func(t *testing.T) {
		call.holdRecording(t)
		locked := call.begin(t)
		execCleanupFixture(t, locked, `lock table recording_capture_misses in access exclusive mode`)
		call.live(t, turnPage)
		if err := locked.Rollback(t.Context()); err != nil {
			t.Fatal(err)
		}
		call.wantMisses(t)
	})

	t.Run("two classes in one transaction", func(t *testing.T) {
		other := newCommittedCall(t, pool)
		call.holdRecording(t)
		call.live(t, turnPage, `update sync_presenting_documents set page=page+1 where episode_id<>$1`)
		call.wantMisses(t, "presented_file 55P03")
		other.wantMisses(t, "presented_file skipped")
	})

	t.Run("participant leaves while presenting", func(t *testing.T) {
		call.holdRecording(t)
		call.live(t, takeDown, dropPage, `update participants set status='left' where episode_id=$1`)
		if present := call.count(t, `select count(*) from participants join recordings recording using (episode_id) where recording.id=$1 and participants.status='active'`); present != 0 {
			t.Errorf("%d participants are still in the class", present)
		}
		call.wantMisses(t, "presented_file 55P03")
	})

	t.Run("Episode end", func(t *testing.T) {
		call.holdRecording(t)
		call.live(t, `delete from sync_agent_cards where episode_id=$1`, `update episodes set status='ended' where id=$1`)
		if ended := call.count(t, `select count(*) from episodes episode join recordings recording on recording.episode_id=episode.id where recording.id=$1 and episode.status='ended'`); ended != 1 {
			t.Error("the class did not end")
		}
		call.wantMisses(t, "card 55P03")
	})

	t.Run("erasing the tenant erases its misses", func(t *testing.T) {
		keep := newCommittedCall(t, pool)
		if _, err := pool.Exec(t.Context(), `insert into recording_capture_misses(tenant_id,recording_id,source,error_code) values($1,$2,'card','55P03'),($3,$4,'card','55P03')`,
			call.TenantID.Bytes(), call.RecordingID.Bytes(), keep.TenantID.Bytes(), keep.RecordingID.Bytes()); err != nil {
			t.Fatal(err)
		}
		rows, err := pool.Query(t.Context(), `select id::text, name from tenants`)
		if err != nil {
			t.Fatal(err)
		}
		tenants, err := pgx.CollectRows(rows, pgx.RowToStructByPos[tenantpurge.Identity])
		if err != nil {
			t.Fatal(err)
		}
		var scope tenantpurge.Scope
		for _, tenant := range tenants {
			if tenant.ID == call.TenantID.String() {
				scope.Delete = append(scope.Delete, tenant)
			} else {
				scope.Keep = append(scope.Keep, tenant)
			}
		}
		plan, err := postgres.NewTenantPurgeRepository(pool).Snapshot(t.Context(), scope, false)
		if err != nil {
			t.Fatal(err)
		}
		index := slices.IndexFunc(plan.Tables, func(table tenantpurge.Table) bool { return table.Name == "recording_capture_misses" })
		if index < 0 || plan.Tables[index].Count != 1 {
			t.Fatalf("the erase plan does not take exactly this tenant's miss: %+v", plan.Tables)
		}
	})
}
