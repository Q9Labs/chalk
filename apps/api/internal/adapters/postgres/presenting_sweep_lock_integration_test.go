package postgres

import (
	"context"
	"errors"
	"testing"
	"time"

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
