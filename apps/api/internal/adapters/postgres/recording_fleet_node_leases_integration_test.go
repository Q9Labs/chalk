package postgres_test

import (
	"crypto/rand"
	"encoding/hex"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

// The node list counts each worker's live leases once for the whole list. A node only sees leases it owns,
// expired leases stop counting, and revoked identities stay listed with their own count.
func TestRecordingFleetNodeObservationsCountLiveLeasesPerWorker(t *testing.T) {
	tx, fixture := newAllocationCleanupFixture(t, false, "capture")
	t.Cleanup(func() { _ = tx.Rollback(t.Context()) })
	suffix := make([]byte, 4)
	if _, err := rand.Read(suffix); err != nil {
		t.Fatal(err)
	}
	environment := "leases-" + hex.EncodeToString(suffix)
	var leasing, idle, revoked string
	if err := tx.QueryRow(t.Context(), `select gen_random_uuid()::text, gen_random_uuid()::text, gen_random_uuid()::text`).
		Scan(&leasing, &idle, &revoked); err != nil {
		t.Fatal(err)
	}
	digest := strings.Repeat("a", 64)
	for _, node := range []struct {
		provider, state string
		worker          string
	}{{"node-a", "active", leasing}, {"node-b", "active", idle}, {"node-c", "revoked", revoked}} {
		execCleanupFixture(t, tx, `insert into recording_fleet_nodes(environment, role, provider_id, node_name, region, release_id,
			image_digest, boot_generation, inventory_digest, worker_id, state, revoked_at)
			values ($1, 'capture', $2, $2, 'nyc3', 'release', 'sha256:'||$3, 1, $3, $4::uuid, $5, case when $5 = 'revoked' then now() end)`,
			environment, node.provider, digest, node.worker, node.state)
	}
	execCleanupFixture(t, tx, `update recording_jobs set state='leased', lease_owner=$2, lease_token='lease-token',
		lease_expires_at=now()+interval '1 minute' where id=$1`, fixture.jobID.Bytes(), leasing)

	leases := func() map[string]int32 {
		t.Helper()
		rows, err := sqlc.New(tx).ListRecordingFleetNodeObservations(t.Context(), sqlc.ListRecordingFleetNodeObservationsParams{
			Environment: environment, Role: "capture",
		})
		if err != nil {
			t.Fatal(err)
		}
		counts := map[string]int32{}
		for _, row := range rows {
			counts[row.ProviderID] = row.ActiveLeases
			if row.IdentityRevoked != (row.ProviderID == "node-c") {
				t.Fatalf("%s identity_revoked=%v", row.ProviderID, row.IdentityRevoked)
			}
		}
		return counts
	}
	if got := leases(); len(got) != 3 || got["node-a"] != 1 || got["node-b"] != 0 || got["node-c"] != 0 {
		t.Fatalf("live lease counts = %v, want node-a:1 node-b:0 node-c:0", got)
	}

	execCleanupFixture(t, tx, `update recording_jobs set lease_expires_at=now()-interval '1 second' where id=$1`, fixture.jobID.Bytes())
	if got := leases(); got["node-a"] != 0 {
		t.Fatalf("an expired lease still counted: %v", got)
	}
}
