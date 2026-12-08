package postgres_test

import (
	"crypto/rand"
	"encoding/hex"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

// The node list counts each worker's live leases once for the whole list. It shows every active and draining
// node, and a revoked node only while it still holds a live lease: revoked identities are kept forever, and the
// controller observes a revoked node it still manages one identity at a time.
func TestRecordingFleetNodeObservationsListLiveNodesAndLeases(t *testing.T) {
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
	}{{"node-a", "active", leasing}, {"node-b", "draining", idle}, {"node-c", "revoked", revoked}} {
		execCleanupFixture(t, tx, `insert into recording_fleet_nodes(environment, role, provider_id, node_name, region, release_id,
			image_digest, boot_generation, inventory_digest, worker_id, state, revoked_at)
			values ($1, 'capture', $2, $2, 'nyc3', 'release', 'sha256:'||$3, 1, $3, $4::uuid, $5, case when $5 = 'revoked' then now() end)`,
			environment, node.provider, digest, node.worker, node.state)
	}
	lease := func(owner string, expiresIn string) {
		t.Helper()
		execCleanupFixture(t, tx, `update recording_jobs set state='leased', lease_owner=$2, lease_token='lease-token',
			lease_expires_at=now()+$3::interval where id=$1`, fixture.jobID.Bytes(), owner, expiresIn)
	}
	listed := func() map[string]int32 {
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
	expect := func(want map[string]int32) {
		t.Helper()
		got := listed()
		if len(got) != len(want) {
			t.Fatalf("listed %v, want %v", got, want)
		}
		for provider, leases := range want {
			if count, ok := got[provider]; !ok || count != leases {
				t.Fatalf("listed %v, want %v", got, want)
			}
		}
	}

	lease(leasing, "1 minute")
	expect(map[string]int32{"node-a": 1, "node-b": 0})

	// A revoked node still holding a live lease stays visible with its count.
	lease(revoked, "1 minute")
	expect(map[string]int32{"node-a": 0, "node-b": 0, "node-c": 1})

	// Once that lease expires the revoked node drops out, and expired leases never count.
	lease(revoked, "-1 second")
	expect(map[string]int32{"node-a": 0, "node-b": 0})
}
