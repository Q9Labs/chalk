package postgres_test

import (
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

// Archived rows are kept forever, so the list starts from the open ones. It still takes back a claim that expired in
// the same statement, and leaves alone a row that waits for its retry or whose deadline has not come.
func TestDueAutoSpaceLifecyclesListsOpenRowsAndExpiredClaims(t *testing.T) {
	tx, fixture := newAllocationCleanupFixture(t, false, "capture")
	t.Cleanup(func() { _ = tx.Rollback(t.Context()) })
	var tenant pgtype.UUID
	if err := tx.QueryRow(t.Context(), `select tenant_id from recording_jobs where id=$1`, fixture.jobID.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	for _, row := range []struct{ slug, state, deadline, claim, retry, archived string }{
		{"due", "active", "-1 minute", "", "", ""},
		{"later", "active", "1 hour", "", "", ""},
		{"retrying", "active", "-1 minute", "", "1 minute", ""},
		{"claim-expired", "archiving", "-2 minutes", "-1 second", "", ""},
		{"claim-held", "archiving", "-1 minute", "1 minute", "", ""},
		{"archived", "archived", "-1 day", "", "", "-1 hour"},
	} {
		execCleanupFixture(t, tx, `with space as (
				insert into spaces(id, tenant_id, name, slug, media_plane) values (gen_random_uuid(), $1, $2, $2, 'chalk_sfu') returning tenant_id, id)
			insert into auto_space_lifecycles(tenant_id, space_id, state, deadline_at, claim_expires_at, next_retry_at, archive_completed_at)
			select tenant_id, id, $3, now()+$4::interval, now()+nullif($5,'')::interval, now()+nullif($6,'')::interval, now()+nullif($7,'')::interval from space`,
			tenant, row.slug, row.state, row.deadline, row.claim, row.retry, row.archived)
	}

	rows, err := sqlc.New(tx).ListDueAutoSpaceLifecycles(t.Context(), sqlc.ListDueAutoSpaceLifecyclesParams{
		NowAt: pgtype.Timestamptz{Time: time.Now(), Valid: true}, PageSize: 1000,
	})
	if err != nil {
		t.Fatal(err)
	}
	var due []string
	for _, row := range rows {
		if row.TenantID != tenant {
			continue
		}
		var slug string
		if err := tx.QueryRow(t.Context(), `select slug from spaces where tenant_id=$1 and id=$2`, row.TenantID, row.SpaceID).Scan(&slug); err != nil {
			t.Fatal(err)
		}
		due = append(due, slug)
	}
	if want := []string{"claim-expired", "due"}; !slices.Equal(due, want) {
		t.Fatalf("due lifecycles %v, want %v", due, want)
	}
}
