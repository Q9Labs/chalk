package postgres_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// TestWindowNodeStaysBoundWhileItsCaptureHoldsALease is the window controller's delete check: a node whose Episodes
// have all ended stays undeletable while the colocated worker on it still holds a capture lease, because it is
// sealing and uploading the last bundle, and becomes deletable once the capture finishes or its lease lapses.
func TestWindowNodeStaysBoundWhileItsCaptureHoldsALease(t *testing.T) {
	s := newColocatedScenario(t)
	unbound := func() bool {
		t.Helper()
		ok, err := s.queries.IsSFUWindowNodeUnbound(t.Context(), sqlc.IsSFUWindowNodeUnboundParams{Provider: mediaplane.ProviderChalkSFU.SettingName(), NodeID: s.node})
		if err != nil {
			t.Fatal(err)
		}
		return ok
	}
	if unbound() {
		t.Fatal("a node with a live Episode is unbound")
	}
	s.setBinding(t, `update episodes set status='ended', ended_at=now() where id=(select episode_id from recordings where id=$1)`, s.fixture.recordingID.Bytes())
	if !unbound() {
		t.Fatal("a node whose Episode ended with no capture running is still bound")
	}

	claimed, err := s.claim(t, s.worker, colocatedTestGrace)
	if err != nil {
		t.Fatalf("colocated claim: %v", err)
	}
	if unbound() {
		t.Fatal("the node could be deleted while its colocated worker holds the capture's lease and is flushing the last bundle")
	}
	execCleanupFixture(t, s.tx, `update recording_jobs set lease_expires_at=now()-interval '1 second' where id=$1`, claimed.ID)
	if !unbound() {
		t.Fatal("a capture whose lease lapsed, a dead worker, still holds the node")
	}
	execCleanupFixture(t, s.tx, `update recording_jobs set state='succeeded', lease_token=null, lease_owner=null, lease_expires_at=null where id=$1`, claimed.ID)
	if !unbound() {
		t.Fatal("a finished capture still holds the node")
	}
	execCleanupFixture(t, s.tx, `update recording_jobs set state='leased', lease_token='other', lease_owner='fleet', lease_expires_at=now()+interval '1 minute' where id=$1`, claimed.ID)
	s.setBinding(t, `update episodes set config_snapshot = jsonb_set(config_snapshot, '{media_plane_binding,node}', '"another-node"') where id=(select episode_id from recordings where id=$1)`, s.fixture.recordingID.Bytes())
	if !unbound() {
		t.Fatal("another node's capture holds this node")
	}
}

// TestSFUWindowControllerRoleReadsTheCaptureGuard runs the delete check as a role that holds only what the
// controller is granted: SELECT on episodes and the columns of recording_jobs the migration grants.
func TestSFUWindowControllerRoleReadsTheCaptureGuard(t *testing.T) {
	s := newColocatedScenario(t)
	role := "window_guard_" + strings.ReplaceAll(s.node, "-", "_")
	migration, err := os.ReadFile(filepath.Join("..", "..", "..", "db", "migrations", "20261213110000_sfu_window_capture_grants.sql"))
	if err != nil {
		t.Fatal(err)
	}
	up := string(migration)
	up = up[strings.Index(up, "do $$"):strings.Index(up, "-- +goose StatementEnd")]
	execCleanupFixture(t, s.tx, "create role "+role)
	execCleanupFixture(t, s.tx, strings.ReplaceAll(up, "chalk_sfu_window_controller", role))
	execCleanupFixture(t, s.tx, "grant select on episodes to "+role)
	execCleanupFixture(t, s.tx, "set local role "+role)
	if _, err := s.queries.IsSFUWindowNodeUnbound(t.Context(), sqlc.IsSFUWindowNodeUnboundParams{Provider: mediaplane.ProviderChalkSFU.SettingName(), NodeID: s.node}); err != nil {
		t.Fatalf("the controller role cannot run the delete check: %v", err)
	}
	if _, err := s.tx.Exec(t.Context(), "savepoint wider"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.tx.Exec(t.Context(), "select lease_token from recording_jobs limit 1"); err == nil {
		t.Fatal("the controller role reads more of recording_jobs than the guard needs")
	}
	if _, err := s.tx.Exec(t.Context(), "rollback to savepoint wider"); err != nil {
		t.Fatal(err)
	}
}
