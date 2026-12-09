package postgres

import (
	"context"
	"errors"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// bindingQuerier answers the three worker authorization queries with fixed facts.
type bindingQuerier struct {
	recordingFleetAuthorityQuerier
	authorized, claimAuthorized, revoked bool
	revokedErr                           error
}

func (q bindingQuerier) AuthorizeRecordingFleetWorker(context.Context, sqlc.AuthorizeRecordingFleetWorkerParams) (bool, error) {
	return q.authorized, nil
}

func (q bindingQuerier) AuthorizeRecordingFleetWorkerClaim(context.Context, sqlc.AuthorizeRecordingFleetWorkerClaimParams) (sqlc.AuthorizeRecordingFleetWorkerClaimRow, error) {
	return sqlc.AuthorizeRecordingFleetWorkerClaimRow{Authorized: q.claimAuthorized}, nil
}

func (q bindingQuerier) RecordingFleetWorkerRevoked(context.Context, sqlc.RecordingFleetWorkerRevokedParams) (bool, error) {
	return q.revoked, q.revokedErr
}

func TestOnlyARevokedBindingIsReportedRevoked(t *testing.T) {
	worker, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	identity := workeridentity.Identity{WorkerID: worker, Role: workeridentity.RoleCapture}
	lookupFailed := errors.New("connection reset")
	cases := []struct {
		name    string
		querier bindingQuerier
		want    error
	}{
		{"marked revoked", bindingQuerier{revoked: true}, recorderfleet.ErrNodeRevoked},
		{"no row yet, so bootstrap may still be activating", bindingQuerier{}, recorderfleet.ErrNodeNotFound},
		{"revocation lookup failed", bindingQuerier{revokedErr: lookupFailed}, lookupFailed},
	}
	for _, tc := range cases {
		repository := NewRecordingFleetAuthorityRepository(tc.querier)
		for route, authorize := range map[string]func(context.Context, string, workeridentity.Identity) error{
			"binding": repository.AuthorizeWorker,
			"claim":   repository.AuthorizeWorkerClaim,
		} {
			err := authorize(context.Background(), "nightly", identity)
			if !errors.Is(err, tc.want) {
				t.Errorf("%s on the %s route: got %v, want %v", tc.name, route, err, tc.want)
			}
			if errors.Is(err, recorderfleet.ErrNodeRevoked) != (tc.want == recorderfleet.ErrNodeRevoked) {
				t.Errorf("%s on the %s route: only a revoked binding may report revoked, got %v", tc.name, route, err)
			}
		}
	}
}

func TestABoundWorkerIsNeverReportedRevoked(t *testing.T) {
	worker, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	identity := workeridentity.Identity{WorkerID: worker, Role: workeridentity.RoleCapture}
	repository := NewRecordingFleetAuthorityRepository(bindingQuerier{authorized: true, claimAuthorized: true, revokedErr: errors.New("not asked")})
	if err := repository.AuthorizeWorker(context.Background(), "nightly", identity); err != nil {
		t.Fatalf("binding: %v", err)
	}
	if err := repository.AuthorizeWorkerClaim(context.Background(), "nightly", identity); err != nil {
		t.Fatalf("claim: %v", err)
	}
}
