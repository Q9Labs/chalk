package postgres

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/presenting"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func TestPresentingOnePageRenderLifecycleIntegration(t *testing.T) {
	pool := accountTenantIntegrationPool(t)
	repository := NewPresentingRepository(pool)
	fixture := newPresentingFixture(t, pool, "{publishScreen}")
	ctx := context.Background()
	document, err := repository.CreateDocument(ctx, fixture.subject, fixture.attachment, newTestID(t))
	if err != nil {
		t.Fatalf("create document: %v", err)
	}
	if document.InventoryJobID.IsZero() {
		t.Fatal("document creation did not atomically create an inventory job")
	}
	now := time.Now().UTC()
	token, _ := utilities.NewID()
	claimed, err := repository.ClaimRenderJob(ctx, document.InventoryJobID, 1, now, now.Add(time.Minute), token, "document-renderer")
	if err != nil {
		t.Fatalf("claim inventory job: %v", err)
	}
	lease := claimed.Job.RenderLease
	trackTestUploads(t, repository, lease, 1)
	report := presenting.InventoryReport{Lease: lease, PageCount: 1, Pages: []presenting.PageSpec{{Page: 1, Width: 1600, Height: 900}}}
	jobs, err := repository.CompleteInventory(ctx, report, 25)
	if err != nil {
		t.Fatalf("complete one-page inventory: %v", err)
	}
	if len(jobs) != 0 {
		t.Fatalf("one-page document fanned out unexpectedly: %+v", jobs)
	}
	stored, err := repository.AuthorizedDocument(ctx, fixture.subject, document.DocumentID)
	if err != nil {
		t.Fatalf("read completed document: %v", err)
	}
	if stored.Status != "ready" || stored.PageCount != 1 {
		t.Fatalf("one-page document status = %+v", stored)
	}
	pages, err := repository.ListPages(ctx, stored)
	if err != nil {
		t.Fatalf("list pages: %v", err)
	}
	if len(pages) != 1 || pages[0].Status != "ready" || pages[0].ImageKey == "" || pages[0].ThumbnailKey == "" {
		t.Fatalf("published page = %+v", pages)
	}
	if err := repository.CompleteRenderJob(ctx, lease); err != nil {
		t.Fatalf("repeated inventory completion must be idempotent: %v", err)
	}
}

// A renderer outage used to be retried at once, so it spent all four attempts in seconds.
func TestPresentingRendererOutageSpacesItsAttemptsThenFailsTheDocumentIntegration(t *testing.T) {
	pool := accountTenantIntegrationPool(t)
	repository := NewPresentingRepository(pool)
	fixture := newPresentingFixture(t, pool, "{publishScreen}")
	ctx := context.Background()
	document, err := repository.CreateDocument(ctx, fixture.subject, fixture.attachment, newTestID(t))
	if err != nil {
		t.Fatalf("create document: %v", err)
	}
	now := time.Now().UTC().Add(time.Second)
	claim := func(attempt int, at time.Time) (presenting.RenderLease, error) {
		token, _ := utilities.NewID()
		claimed, err := repository.ClaimRenderJob(ctx, document.InventoryJobID, attempt, at, time.Now().UTC().Add(time.Hour), token, "document-renderer")
		return claimed.Job.RenderLease, err
	}
	offered := func(at time.Time) bool {
		stale, err := repository.ListStaleRenderJobs(ctx, at, 1000)
		if err != nil {
			t.Fatalf("list stale jobs: %v", err)
		}
		return slices.ContainsFunc(stale, func(job presenting.RenderJob) bool { return job.JobID == document.InventoryJobID })
	}
	read := func() (job, documentStatus, jobCode, documentCode string) {
		if err := pool.QueryRow(ctx, `select job.status, document.status, coalesce(job.error_code, ''), coalesce(document.failure_code, '')
			from presenting_render_jobs job join presenting_documents document using (tenant_id, space_id, document_id)
			where job.job_id = $1`, uuid(document.InventoryJobID)).Scan(&job, &documentStatus, &jobCode, &documentCode); err != nil {
			t.Fatalf("read job: %v", err)
		}
		return job, documentStatus, jobCode, documentCode
	}
	outage := presenting.RenderFailure{Code: presenting.InfrastructureFailure, Message: "sandbox unavailable"}
	for attempt, wait := range map[int]time.Duration{1: 15 * time.Second, 2: 30 * time.Second, 3: time.Minute} {
		if got := presenting.RenderBackoff.After(attempt); got != wait {
			t.Fatalf("wait after attempt %d = %s, want %s", attempt, got, wait)
		}
	}
	for attempt := 1; attempt < presenting.RenderAttemptLimit; attempt++ {
		lease, err := claim(attempt, now)
		if err != nil {
			t.Fatalf("claim attempt %d: %v", attempt, err)
		}
		if err := repository.FailRenderJob(ctx, lease, outage, now); err != nil {
			t.Fatalf("report outage on attempt %d: %v", attempt, err)
		}
		if job, documentStatus, code, _ := read(); job != "queued" || documentStatus != "preparing" || code != presenting.InfrastructureFailure {
			t.Fatalf("attempt %d left job=%q document=%q code=%q, want a queued retry", attempt, job, documentStatus, code)
		}
		due := now.Add(presenting.RenderBackoff.After(attempt))
		early := due.Add(-time.Second)
		if _, err := claim(attempt+1, early); !errors.Is(err, presenting.ErrNoRenderJob) {
			t.Fatalf("claim before the wait after attempt %d = %v, want no job", attempt, err)
		}
		if offered(early) || !offered(due) {
			t.Fatalf("attempt %d: reconcile offers the job early=%v due=%v, want only when due", attempt, offered(early), offered(due))
		}
		now = due
	}
	lease, err := claim(presenting.RenderAttemptLimit, now)
	if err != nil {
		t.Fatalf("claim the last attempt: %v", err)
	}
	if err := repository.FailRenderJob(ctx, lease, outage, now); err != nil {
		t.Fatalf("report outage on the last attempt: %v", err)
	}
	if job, documentStatus, jobCode, documentCode := read(); job != "failed" || documentStatus != "failed" || jobCode != presenting.InfrastructureFailure || documentCode != presenting.InfrastructureFailure {
		t.Fatalf("last attempt left job=%q (%s) document=%q (%s), want both failed for the outage", job, jobCode, documentStatus, documentCode)
	}
}

func TestPresentingRenderLeaseRenewsOnlyWhileHeldIntegration(t *testing.T) {
	pool := accountTenantIntegrationPool(t)
	repository := NewPresentingRepository(pool)
	fixture := newPresentingFixture(t, pool, "{publishScreen}")
	ctx := context.Background()
	document, err := repository.CreateDocument(ctx, fixture.subject, fixture.attachment, newTestID(t))
	if err != nil {
		t.Fatalf("create document: %v", err)
	}
	now := time.Now().UTC()
	token, _ := utilities.NewID()
	claimed, err := repository.ClaimRenderJob(ctx, document.InventoryJobID, 1, now.Add(time.Second), now.Add(time.Minute), token, "document-renderer")
	if err != nil {
		t.Fatalf("claim: %v", err)
	}
	lease := claimed.Job.RenderLease
	stolen := lease
	stolen.LeaseToken = newTestID(t)
	if err := repository.HeartbeatRenderJob(ctx, stolen, now.Add(time.Hour)); !errors.Is(err, presenting.ErrLeaseLost) {
		t.Fatalf("renew with another token = %v, want lease lost", err)
	}
	if err := repository.HeartbeatRenderJob(ctx, lease, now.Add(4*time.Minute)); err != nil {
		t.Fatalf("renew a held lease: %v", err)
	}
	if _, err := repository.ClaimRenderJob(ctx, document.InventoryJobID, 2, now.Add(2*time.Minute), now.Add(time.Hour), newTestID(t), "document-renderer"); !errors.Is(err, presenting.ErrNoRenderJob) {
		t.Fatalf("claim a renewed job = %v, want no job", err)
	}
	mustExec(t, pool, `update presenting_render_jobs set lease_expires_at = now() - interval '1 second' where job_id = $1`, uuid(document.InventoryJobID))
	if err := repository.HeartbeatRenderJob(ctx, lease, now.Add(time.Hour)); !errors.Is(err, presenting.ErrLeaseLost) {
		t.Fatalf("renew an expired lease = %v, want lease lost", err)
	}
	if _, err := repository.ClaimRenderJob(ctx, document.InventoryJobID, 2, now.Add(time.Second), now.Add(time.Hour), newTestID(t), "document-renderer"); err != nil {
		t.Fatalf("claim after the lease expired: %v", err)
	}
}

func TestPresentingFailureCannotOverwriteSweptTimeoutIntegration(t *testing.T) {
	pool := accountTenantIntegrationPool(t)
	repository := NewPresentingRepository(pool)
	fixture := newPresentingFixture(t, pool, "{publishScreen}")
	ctx := context.Background()
	document, err := repository.CreateDocument(ctx, fixture.subject, fixture.attachment, newTestID(t))
	if err != nil {
		t.Fatalf("create document: %v", err)
	}
	now := time.Now().UTC()
	token, _ := utilities.NewID()
	claimed, err := repository.ClaimRenderJob(ctx, document.InventoryJobID, 1, now, now.Add(time.Minute), token, "document-renderer")
	if err != nil {
		t.Fatalf("claim inventory job: %v", err)
	}
	lease := claimed.Job.RenderLease
	mustExec(t, pool, `update presenting_render_jobs set status='failed', error_code='timeout', error_message='Render worker lease expired at the attempt limit', completed_at=now(), updated_at=now() where tenant_id=$1 and space_id=$2 and document_id=$3 and job_id=$4`, uuid(lease.TenantID), uuid(lease.SpaceID), uuid(lease.DocumentID), uuid(lease.JobID))
	err = repository.FailRenderJob(ctx, lease, presenting.RenderFailure{Code: "corrupt", Message: "late parser report"}, time.Now().UTC())
	if !errors.Is(err, presenting.ErrLeaseLost) {
		t.Fatalf("late failure error = %v", err)
	}
	var code string
	if err := pool.QueryRow(ctx, `select error_code from presenting_render_jobs where tenant_id=$1 and space_id=$2 and document_id=$3 and job_id=$4`, uuid(lease.TenantID), uuid(lease.SpaceID), uuid(lease.DocumentID), uuid(lease.JobID)).Scan(&code); err != nil {
		t.Fatalf("read job error code: %v", err)
	}
	if code != "timeout" {
		t.Fatalf("late failure overwrote timeout with %q", code)
	}
}

func TestPresentingExpiredLeaseCannotCompleteOrFailRenderJobIntegration(t *testing.T) {
	pool := accountTenantIntegrationPool(t)
	repository := NewPresentingRepository(pool)
	ctx := context.Background()
	for _, tc := range []struct {
		name string
		fail bool
	}{
		{name: "complete"},
		{name: "fail", fail: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newPresentingFixture(t, pool, "{publishScreen}")
			document, err := repository.CreateDocument(ctx, fixture.subject, fixture.attachment, newTestID(t))
			if err != nil {
				t.Fatalf("create document: %v", err)
			}
			now := time.Now().UTC()
			token, _ := utilities.NewID()
			claimed, err := repository.ClaimRenderJob(ctx, document.InventoryJobID, 1, now, now.Add(-time.Second), token, "document-renderer")
			if err != nil {
				t.Fatalf("claim inventory job: %v", err)
			}
			lease := claimed.Job.RenderLease
			if tc.fail {
				err = repository.FailRenderJob(ctx, lease, presenting.RenderFailure{Code: "corrupt", Message: "corrupt source"}, time.Now().UTC())
			} else {
				err = repository.CompleteRenderJob(ctx, lease)
			}
			if !errors.Is(err, presenting.ErrLeaseLost) {
				t.Fatalf("expired lease callback error = %v", err)
			}
			var status string
			if err := pool.QueryRow(ctx, `select status from presenting_render_jobs where tenant_id=$1 and space_id=$2 and document_id=$3 and job_id=$4`, uuid(lease.TenantID), uuid(lease.SpaceID), uuid(lease.DocumentID), uuid(lease.JobID)).Scan(&status); err != nil {
				t.Fatalf("read job status: %v", err)
			}
			if status != "leased" {
				t.Fatalf("expired lease changed job status to %q", status)
			}
		})
	}
}
