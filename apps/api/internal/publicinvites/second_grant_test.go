package publicinvites

import (
	"context"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

type sharedSeatAccess struct {
	refreshAccess
	granted PublicAccessGrant
}

func (a *sharedSeatAccess) GrantPublicAccess(context.Context, PublicAccessInput) (PublicAccessGrant, error) {
	return a.granted, nil
}

// raceRepository answers the second of two overlapping requests: the first has just admitted the arrival.
type raceRepository struct {
	refreshRepository
}

func (r *raceRepository) UpdateArrivalState(context.Context, UpdateArrivalStateInput) (Arrival, error) {
	return Arrival{}, ErrArrivalUnavailable
}

func admitSecond(t *testing.T, connection string) (PublicSpaceArrival, *sharedSeatAccess) {
	t.Helper()
	fixture := newRefreshFixture(t)
	access := &sharedSeatAccess{granted: fixture.grant(connection)}
	repository := &raceRepository{refreshRepository{arrival: fixture.arrival}}
	runtime, err := NewRuntime(NewService(repository), refreshSpace{}, refreshLifecycle{}, access, refreshAccounts{}, refreshLinks{})
	if err != nil {
		t.Fatal(err)
	}
	pending := fixture.arrival
	pending.State = ArrivalPending
	result, err := runtime.admitPendingArrival(context.Background(), PublicSpace{}, pending, mediaplane.AllClientProviders())
	if err != nil {
		t.Fatalf("admit: %v", err)
	}
	return result, access
}

func TestTheSecondOfTwoOverlappingRequestsKeepsTheSharedSeat(t *testing.T) {
	result, access := admitSecond(t, "connection-old")
	if len(access.discarded) != 0 {
		t.Fatalf("the second request closed the connection the first one was given: %+v", access.discarded)
	}
	if result.Access == nil || result.Access.ProviderSubject != "connection-old" {
		t.Fatalf("access = %+v, want the shared seat", result.Access)
	}
}

func TestAnOverlappingRequestWithItsOwnConnectionClosesIt(t *testing.T) {
	result, access := admitSecond(t, "connection-extra")
	if len(access.discarded) != 1 || access.discarded[0].ProviderSubject != "connection-extra" {
		t.Fatalf("discarded = %+v, want the connection nobody will use", access.discarded)
	}
	if result.Access != nil {
		t.Fatalf("access = %+v, want none", result.Access)
	}
}
