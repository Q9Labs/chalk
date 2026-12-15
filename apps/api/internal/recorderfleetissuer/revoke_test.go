package recorderfleetissuer

import (
	"context"
	"errors"
	"net/netip"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

const testOwnerTag = "chalk-recorder-owner-test"

// inventory reports one active node per provider ID, tagged and shaped exactly as the matching request expects.
type inventory map[string]recorderfleet.BootstrapRequest

func (nodes inventory) InspectNode(_ context.Context, _ recorderfleet.PoolKey, providerID string) (recorderfleet.Node, netip.Addr, error) {
	request := nodes[providerID]
	node := recorderfleet.Node{
		ProviderID: request.ProviderID, Name: request.NodeName, Status: "active", Region: request.Region, BootGeneration: request.BootGeneration,
		Tags: []string{
			testOwnerTag, recorderfleet.EnvironmentTag(request.Key.Environment), recorderfleet.RoleTag(request.Key.Role),
			recorderfleet.ReleaseTag(request.ReleaseID), recorderfleet.ImageTag(request.ImageDigest), recorderfleet.BootTag(request.BootGeneration),
		},
	}
	return node, netip.MustParseAddr("203.0.113.10"), nil
}

func bootstrapRequest(providerID string, role workeridentity.Role, generation uint64) recorderfleet.BootstrapRequest {
	return recorderfleet.BootstrapRequest{
		Key: recorderfleet.PoolKey{Environment: "production", Role: role}, ProviderID: providerID, NodeName: "chalk-recorder-" + providerID,
		Region: "sgp1", ReleaseID: "release-1", ImageDigest: "sha256:" + hex64, BootGeneration: generation,
	}
}

const hex64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func testService(t *testing.T) (*Service, string, inventory) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the issuer store syncs its directory after each write, which Windows refuses, and the issuer runs only on Linux meeting hosts")
	}
	path := filepath.Join(t.TempDir(), "issuer.json")
	store, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	nodes := inventory{}
	return &Service{store: store, now: func() time.Time { return now }, environment: "production", ownerTag: testOwnerTag, inventory: nodes}, path, nodes
}

func register(t *testing.T, service *Service, nodes inventory, request recorderfleet.BootstrapRequest) (recorderfleet.NodeIdentity, error) {
	t.Helper()
	nodes[request.ProviderID] = request
	node, _, _ := nodes.InspectNode(context.Background(), request.Key, request.ProviderID)
	request.InventoryDigest = recorderfleet.InventoryDigest(node)
	nodes[request.ProviderID] = request
	identity, _, err := service.Register(context.Background(), request)
	return identity, err
}

func foreignIdentity(t *testing.T, providerID string, generation uint64) recorderfleet.NodeIdentity {
	t.Helper()
	workerID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	return recorderfleet.NodeIdentity{ProviderID: providerID, WorkerID: workerID.String(), Role: workeridentity.RoleCapture, BootGeneration: generation}
}

// After a meeting host rolls back, its issuer state predates workers another issuer registered. The fleet controller
// must still be able to revoke them, or they stay draining forever and hold pool slots.
func TestRevokeRecordsAWorkerThisIssuerNeverRegisteredAsRevoked(t *testing.T) {
	service, path, _ := testService(t)
	foreign := foreignIdentity(t, "501", 3)

	if err := service.Revoke(foreign); err != nil {
		t.Fatalf("revoke unknown worker: %v", err)
	}
	if err := service.Revoke(foreign); err != nil {
		t.Fatalf("revoke is not idempotent: %v", err)
	}
	impostor := foreign
	impostor.BootGeneration = 4
	if err := service.Revoke(impostor); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoke of a different identity for the same node = %v, want unauthorized", err)
	}
	for name, incomplete := range map[string]recorderfleet.NodeIdentity{
		"worker id that is not an issued id": {ProviderID: "502", WorkerID: "not-an-id", Role: workeridentity.RoleCapture, BootGeneration: 1},
		"unknown role":                       {ProviderID: "503", WorkerID: foreign.WorkerID, Role: "operator", BootGeneration: 1},
	} {
		if err := service.Revoke(incomplete); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("revoke with %s = %v, want unauthorized", name, err)
		}
	}

	// The record survives a restart, and the worker can neither bootstrap nor renew against it.
	reopened, err := OpenStore(path)
	if err != nil {
		t.Fatalf("reopen issuer state with the revoked record: %v", err)
	}
	service.store = reopened
	if _, err := service.registration(foreign.ProviderID); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("registration lookup = %v, want unauthorized", err)
	}
	workerID, _ := utilities.ParseID(foreign.WorkerID)
	if _, err := service.registrationByWorker(workeridentity.Identity{WorkerID: workerID, Role: foreign.Role}); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("worker lookup = %v, want unauthorized", err)
	}
}

// A foreign revocation blocks only the boot it names: the same boot stays revoked, while a later boot of the node in the
// same role registers normally. A revocation of a worker this issuer did register still blocks the node for good.
func TestRegisterAfterAForeignRevocation(t *testing.T) {
	service, _, nodes := testService(t)
	if err := service.Revoke(foreignIdentity(t, "601", 3)); err != nil {
		t.Fatal(err)
	}
	if _, err := register(t, service, nodes, bootstrapRequest("601", workeridentity.RoleCapture, 3)); !errors.Is(err, ErrConflict) {
		t.Fatalf("register the revoked boot = %v, want conflict", err)
	}
	if _, err := register(t, service, nodes, bootstrapRequest("601", workeridentity.RoleRender, 4)); !errors.Is(err, ErrConflict) {
		t.Fatalf("register the node in another role = %v, want conflict", err)
	}
	identity, err := register(t, service, nodes, bootstrapRequest("601", workeridentity.RoleCapture, 4))
	if err != nil {
		t.Fatalf("register a later boot over a foreign revocation: %v", err)
	}
	if identity.BootGeneration != 4 || identity.Role != workeridentity.RoleCapture {
		t.Fatalf("registered identity = %+v", identity)
	}
	if _, err := service.registration("601"); err != nil {
		t.Fatalf("the later boot is not registered: %v", err)
	}

	// A worker this issuer registered and revoked stays revoked, whatever boot comes next.
	if err := service.Revoke(identity); err != nil {
		t.Fatal(err)
	}
	if _, err := register(t, service, nodes, bootstrapRequest("601", workeridentity.RoleCapture, 5)); !errors.Is(err, ErrConflict) {
		t.Fatalf("register after revoking an issued identity = %v, want conflict", err)
	}
}
