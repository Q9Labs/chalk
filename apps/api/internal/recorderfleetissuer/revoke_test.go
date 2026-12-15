package recorderfleetissuer

import (
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// After a meeting host rolls back, its issuer state predates workers another issuer registered. The fleet controller
// must still be able to revoke them, or they stay draining forever and hold pool slots.
func TestRevokeRecordsAWorkerThisIssuerNeverRegisteredAsRevoked(t *testing.T) {
	path := filepath.Join(t.TempDir(), "issuer.json")
	store, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	service := &Service{store: store, now: func() time.Time { return now }}
	workerID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	foreign := recorderfleet.NodeIdentity{ProviderID: "501", WorkerID: workerID.String(), Role: workeridentity.RoleCapture, BootGeneration: 3}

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

	// The record survives a restart, and the worker can neither bootstrap nor renew against it.
	reopened, err := OpenStore(path)
	if err != nil {
		t.Fatalf("reopen issuer state with the revoked record: %v", err)
	}
	service.store = reopened
	if _, err := service.registration(foreign.ProviderID); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("registration lookup = %v, want unauthorized", err)
	}
	if _, err := service.registrationByWorker(workeridentity.Identity{WorkerID: workerID, Role: foreign.Role}); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("worker lookup = %v, want unauthorized", err)
	}
}
