package postgres

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/presenting"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// The render sweep runs inside every claim and reconcile. A row another transaction holds must not stall either one:
// the sweep skips it, finishes the rest, and sweeps the held row on a later pass.
func TestPresentingSweepSkipsRowsHeldByAnotherTransactionIntegration(t *testing.T) {
	pool := accountTenantIntegrationPool(t)
	repository := NewPresentingRepository(pool)
	fixture := newPresentingFixture(t, pool, "{publishScreen}")
	ctx := context.Background()
	cleanupPresentingRenderJobsForFixture(t, pool, fixture)

	type heldCase struct {
		name string
		// insert creates the held job and returns its document, its job, the statement that locks the held row, the
		// lock arguments, and the job status and error code the next sweep must reach once the lock is gone.
		insert func(t *testing.T) (documentID, jobID utilities.ID, lock string, lockArguments []any, status, code string)
	}
	cases := []heldCase{
		{name: "terminal document", insert: func(t *testing.T) (utilities.ID, utilities.ID, string, []any, string, string) {
			documentID, jobID := newTestID(t), newTestID(t)
			insertFailedDocumentJob(t, repository, fixture, documentID, jobID)
			return documentID, jobID, `select 1 from presenting_documents where tenant_id=$1 and space_id=$2 and document_id=$3 for update`,
				[]any{uuid(fixture.tenant), uuid(fixture.space), uuid(documentID)}, "failed", "document_terminal"
		}},
		{name: "terminal job", insert: func(t *testing.T) (utilities.ID, utilities.ID, string, []any, string, string) {
			documentID, jobID := newTestID(t), newTestID(t)
			insertFailedDocumentJob(t, repository, fixture, documentID, jobID)
			return documentID, jobID, `select 1 from presenting_render_jobs where tenant_id=$1 and space_id=$2 and document_id=$3 and job_id=$4 for update`,
				[]any{uuid(fixture.tenant), uuid(fixture.space), uuid(documentID), uuid(jobID)}, "failed", "document_terminal"
		}},
		{name: "expired lease document", insert: func(t *testing.T) (utilities.ID, utilities.ID, string, []any, string, string) {
			documentID, jobID := newTestID(t), newTestID(t)
			mustExec(t, pool, `insert into presenting_documents(tenant_id,space_id,episode_id,document_id,attachment_id,created_by_participant_id,created_by_participant_generation,file_name,mime_type,byte_length,source_object_key,source_sha256,status,page_count)
				values($1,$2,$3,$4,$5,$6,1,'deck.pdf','application/pdf',1024,'held-timeout-source',repeat('c',32)::bytea,'preparing',10)`,
				uuid(fixture.tenant), uuid(fixture.space), uuid(fixture.episode), uuid(documentID), uuid(newTestID(t)), uuid(fixture.participant))
			mustExec(t, pool, `insert into presenting_render_jobs(tenant_id,space_id,document_id,job_id,kind,page_start,page_end,status,attempt_count,attempt_limit,lease_token,lease_owner,lease_expires_at,available_at)
				values($1,$2,$3,$4,'pages',1,1,'leased',1,1,gen_random_uuid(),'document-renderer',now()-interval '2 minutes',now()-interval '3 minutes')`,
				uuid(fixture.tenant), uuid(fixture.space), uuid(documentID), uuid(jobID))
			return documentID, jobID, `select 1 from presenting_documents where tenant_id=$1 and space_id=$2 and document_id=$3 for update`,
				[]any{uuid(fixture.tenant), uuid(fixture.space), uuid(documentID)}, "failed", "timeout"
		}},
		{name: "expired source attachment", insert: func(t *testing.T) (utilities.ID, utilities.ID, string, []any, string, string) {
			attachmentID := insertAdditionalPresentingAttachment(t, pool, fixture)
			mustExec(t, pool, `update sync_chat_attachments set expires_at=now()-interval '1 minute' where tenant_id=$1 and space_id=$2 and attachment_id=$3`,
				uuid(fixture.tenant), uuid(fixture.space), uuid(attachmentID))
			documentID, jobID := newTestID(t), newTestID(t)
			mustExec(t, pool, `insert into presenting_documents(tenant_id,space_id,episode_id,document_id,attachment_id,created_by_participant_id,created_by_participant_generation,file_name,mime_type,byte_length,source_object_key,source_sha256,status,page_count)
				values($1,$2,$3,$4,$5,$6,1,'deck.pdf','application/pdf',1024,'held-attachment-source',repeat('d',32)::bytea,'preparing',10)`,
				uuid(fixture.tenant), uuid(fixture.space), uuid(fixture.episode), uuid(documentID), uuid(attachmentID), uuid(fixture.participant))
			mustExec(t, pool, `insert into presenting_render_jobs(tenant_id,space_id,document_id,job_id,kind,page_start,page_end,status,available_at)
				values($1,$2,$3,$4,'pages',1,1,'queued',now()-interval '1 minute')`, uuid(fixture.tenant), uuid(fixture.space), uuid(documentID), uuid(jobID))
			return documentID, jobID, `select 1 from sync_chat_attachments where tenant_id=$1 and space_id=$2 and attachment_id=$3 for update`,
				[]any{uuid(fixture.tenant), uuid(fixture.space), uuid(attachmentID)}, "failed", "source_expired"
		}},
	}

	jobState := func(t *testing.T, documentID, jobID utilities.ID) (string, string) {
		t.Helper()
		var status, code string
		if err := pool.QueryRow(ctx, `select status,coalesce(error_code,'') from presenting_render_jobs where tenant_id=$1 and space_id=$2 and document_id=$3 and job_id=$4`,
			uuid(fixture.tenant), uuid(fixture.space), uuid(documentID), uuid(jobID)).Scan(&status, &code); err != nil {
			t.Fatalf("read render job: %v", err)
		}
		return status, code
	}
	claim := func(ctx context.Context, jobID utilities.ID) error {
		token, _ := utilities.NewID()
		now := time.Now().UTC()
		_, err := repository.ClaimRenderJob(ctx, jobID, 1, now, now.Add(time.Minute), token, "document-renderer")
		if errors.Is(err, presenting.ErrNoRenderJob) {
			return nil
		}
		return err
	}

	for _, heldCase := range cases {
		t.Run(heldCase.name, func(t *testing.T) {
			heldDocument, heldJob, lock, lockArguments, wantStatus, wantCode := heldCase.insert(t)
			freeDocument, freeJob := newTestID(t), newTestID(t)
			insertFailedDocumentJob(t, repository, fixture, freeDocument, freeJob)

			holder, err := pool.Begin(ctx)
			if err != nil {
				t.Fatalf("begin holder: %v", err)
			}
			defer holder.Rollback(ctx)
			if _, err := holder.Exec(ctx, lock, lockArguments...); err != nil {
				t.Fatalf("hold row: %v", err)
			}

			// Waiting on the held row would run into this deadline.
			bounded, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			if err := claim(bounded, freeJob); err != nil {
				t.Fatalf("claim while a row is held: %v", err)
			}
			if _, err := repository.ListStaleRenderJobs(bounded, time.Now().UTC(), 10); err != nil {
				t.Fatalf("reconcile while a row is held: %v", err)
			}
			if status, code := jobState(t, freeDocument, freeJob); status != "failed" || code != "document_terminal" {
				t.Fatalf("free terminal job status=%q code=%q; want failed document_terminal", status, code)
			}
			if status, _ := jobState(t, heldDocument, heldJob); status == "failed" {
				t.Fatal("the sweep failed a job whose row, document or source another transaction holds")
			}

			if err := holder.Rollback(ctx); err != nil {
				t.Fatalf("release held row: %v", err)
			}
			if err := claim(ctx, freeJob); err != nil {
				t.Fatalf("claim after release: %v", err)
			}
			if status, code := jobState(t, heldDocument, heldJob); status != wantStatus || code != wantCode {
				t.Fatalf("held job after release status=%q code=%q; want %s %s", status, code, wantStatus, wantCode)
			}
		})
	}
}

// An attachment the chat send attaches after the sweep's statement took its snapshot is locked in its new, attached
// version. The sweep must judge the row it locked, not the snapshot, or it fails a job whose PDF is attached.
func TestPresentingSweepRechecksAnAttachmentAttachedAfterItsSnapshotIntegration(t *testing.T) {
	pool := accountTenantIntegrationPool(t)
	fixture := newPresentingFixture(t, pool, "{publishScreen}")
	ctx := context.Background()
	cleanupPresentingRenderJobsForFixture(t, pool, fixture)
	attachmentID := insertAdditionalPresentingAttachment(t, pool, fixture)
	mustExec(t, pool, `update sync_chat_attachments set expires_at=now()-interval '1 minute' where tenant_id=$1 and space_id=$2 and attachment_id=$3`,
		uuid(fixture.tenant), uuid(fixture.space), uuid(attachmentID))
	documentID, jobID := newTestID(t), newTestID(t)
	mustExec(t, pool, `insert into presenting_documents(tenant_id,space_id,episode_id,document_id,attachment_id,created_by_participant_id,created_by_participant_generation,file_name,mime_type,byte_length,source_object_key,source_sha256,status,page_count)
		values($1,$2,$3,$4,$5,$6,1,'deck.pdf','application/pdf',1024,'race-attachment-source',repeat('e',32)::bytea,'preparing',10)`,
		uuid(fixture.tenant), uuid(fixture.space), uuid(fixture.episode), uuid(documentID), uuid(attachmentID), uuid(fixture.participant))
	mustExec(t, pool, `insert into presenting_render_jobs(tenant_id,space_id,document_id,job_id,kind,page_start,page_end,status,available_at)
		values($1,$2,$3,$4,'pages',1,1,'queued',now()-interval '1 minute')`, uuid(fixture.tenant), uuid(fixture.space), uuid(documentID), uuid(jobID))

	// The sweep's connection resolves now() to a function that first waits on an advisory lock the attaching
	// transaction holds, so the sweep takes its snapshot, then stops before it locks the attachment until the
	// attach has committed.
	schema := pgx.Identifier{"sweep_race_" + strings.ReplaceAll(newTestID(t).String(), "-", "")}.Sanitize()
	mustExec(t, pool, `create schema `+schema)
	t.Cleanup(func() { mustExec(t, pool, `drop schema `+schema+` cascade`) })
	mustExec(t, pool, `create function `+schema+`.now() returns timestamptz language plpgsql volatile cost 1 as
		$$ begin perform pg_advisory_xact_lock_shared(7318); return pg_catalog.now(); end $$`)
	pooled, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire sweeper: %v", err)
	}
	// The shadowing search path must not outlive this test on a pooled connection.
	sweeper := pooled.Hijack()
	defer sweeper.Close(ctx)
	if _, err := sweeper.Exec(ctx, `select set_config('search_path', $1 || ', pg_catalog, ' || current_setting('search_path'), false)`, schema); err != nil {
		t.Fatalf("shadow now(): %v", err)
	}

	attach, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin attach: %v", err)
	}
	defer attach.Rollback(ctx)
	if _, err := attach.Exec(ctx, `select pg_advisory_xact_lock(7318)`); err != nil {
		t.Fatalf("hold advisory lock: %v", err)
	}
	if _, err := attach.Exec(ctx, `insert into sync_chat_messages(tenant_id,space_id,episode_id,sequence,message_id,participant_id,participant_generation,client_message_id,request_fingerprint,display_name,message_text,encoded_bytes,created_at)
		values($1,$2,$3,999999,gen_random_uuid(),$4,1,'snapshot-race-message',repeat('c',32)::bytea,'Presenter','',1,now())`, uuid(fixture.tenant), uuid(fixture.space), uuid(fixture.episode), uuid(fixture.participant)); err != nil {
		t.Fatalf("send chat message: %v", err)
	}
	if _, err := attach.Exec(ctx, `update sync_chat_attachments set status='attached',message_sequence=999999,message_ordinal=4,attached_at=now() where tenant_id=$1 and space_id=$2 and attachment_id=$3`,
		uuid(fixture.tenant), uuid(fixture.space), uuid(attachmentID)); err != nil {
		t.Fatalf("attach: %v", err)
	}

	var sweeperPID uint32
	if err := sweeper.QueryRow(ctx, `select pg_backend_pid()`).Scan(&sweeperPID); err != nil {
		t.Fatalf("read sweeper pid: %v", err)
	}
	bounded, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	swept := make(chan error, 1)
	go func() { swept <- sqlc.New(sweeper).TerminalizePresentingRenderJobs(bounded) }()
	for waiting := false; !waiting; {
		if err := pool.QueryRow(bounded, `select exists(select 1 from pg_locks where locktype='advisory' and not granted and pid=$1)`, sweeperPID).Scan(&waiting); err != nil {
			t.Fatalf("watch the sweep: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := attach.Commit(ctx); err != nil {
		t.Fatalf("commit attach: %v", err)
	}
	if err := <-swept; err != nil {
		t.Fatalf("sweep: %v", err)
	}

	var status, code string
	if err := pool.QueryRow(ctx, `select status,coalesce(error_code,'') from presenting_render_jobs where tenant_id=$1 and space_id=$2 and document_id=$3 and job_id=$4`,
		uuid(fixture.tenant), uuid(fixture.space), uuid(documentID), uuid(jobID)).Scan(&status, &code); err != nil {
		t.Fatalf("read render job: %v", err)
	}
	if status != "queued" {
		t.Fatalf("job status=%q code=%q after its attachment was attached mid-sweep; want queued", status, code)
	}
}
