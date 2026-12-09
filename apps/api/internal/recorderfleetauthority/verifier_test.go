package recorderfleetauthority

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

type fixedBase struct{ identity workeridentity.Identity }

func (b fixedBase) Verify(*http.Request) (workeridentity.Identity, error) { return b.identity, nil }

type fixedAuthorizer struct{ bound, claim error }

func (a fixedAuthorizer) AuthorizeWorker(context.Context, workeridentity.Identity) error {
	return a.bound
}
func (a fixedAuthorizer) AuthorizeWorkerClaim(context.Context, workeridentity.Identity) error {
	return a.claim
}

func verify(t *testing.T, authorizer fixedAuthorizer, path string) (workeridentity.Identity, error) {
	t.Helper()
	worker, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	identity := workeridentity.Identity{WorkerID: worker, Role: workeridentity.RoleCapture}
	verifier, err := NewBoundWorkerVerifier(fixedBase{identity}, authorizer)
	if err != nil {
		t.Fatal(err)
	}
	got, verifyErr := verifier.Verify(httptest.NewRequest(http.MethodPost, path, nil))
	if verifyErr != nil && got != identity {
		t.Fatalf("a rejected worker's verified identity is returned for the log: got %v, want %v", got, identity)
	}
	return got, verifyErr
}

func TestClaimRefusedForReadinessIsNotARevokedBinding(t *testing.T) {
	// The claim query also fails for stale or not-ready readiness; the binding check says the node is still bound.
	_, err := verify(t, fixedAuthorizer{claim: recorderfleet.ErrNodeNotFound}, "/internal/v1/recorder/jobs/claim")
	if errors.Is(err, recorderfleet.ErrNodeNotFound) || !errors.Is(err, workeridentity.ErrUnverifiedPeer) {
		t.Fatalf("a bound worker with stale readiness must stay recoverable, got %v", err)
	}
}

func TestMissingBindingIsRevokedOnEveryRoute(t *testing.T) {
	gone := fixedAuthorizer{bound: recorderfleet.ErrNodeNotFound, claim: recorderfleet.ErrNodeNotFound}
	for _, path := range []string{"/internal/v1/recorder/jobs/claim", "/internal/v1/recorder/pool-health"} {
		if _, err := verify(t, gone, path); !errors.Is(err, recorderfleet.ErrNodeNotFound) {
			t.Errorf("%s: want the missing binding reported, got %v", path, err)
		}
	}
}
