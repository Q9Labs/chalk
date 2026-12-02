package publicinvites

import (
	"context"
	"errors"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// A guest's tab was frozen or backgrounded long enough for the SFU to close its media session. The
// refresh that follows must replace the connection, as a member refresh does, not answer 404.
func TestRefreshAccessReplacesAClosedMediaSession(t *testing.T) {
	fixture := newRefreshFixture(t)
	fixture.access.refresh = func(input PublicAccessInput) (PublicAccessGrant, error) {
		if !input.ReplaceMediaConnection {
			return PublicAccessGrant{}, mediaplane.ErrConnectionNotFound
		}
		return fixture.grant("connection-new"), nil
	}

	grant, err := fixture.runtime.RefreshAccess(context.Background(), fixture.input(false))
	if err != nil {
		t.Fatalf("RefreshAccess() error = %v", err)
	}
	if grant.ProviderSubject != "connection-new" {
		t.Fatalf("ProviderSubject = %q, want the replacement connection", grant.ProviderSubject)
	}
	if got := fixture.access.replaceRequests; len(got) != 2 || got[0] || !got[1] {
		t.Fatalf("refresh requests asked replace=%v, want a resume and then one replacement", got)
	}
	update := fixture.repository.updates
	if len(update) != 1 || update[0].ProviderSubject != "connection-new" || update[0].ExpectedProviderSubject != "connection-old" || !update[0].MatchProviderBinding {
		t.Fatalf("arrival updates = %+v, want the new binding fenced on the old one", update)
	}
	if len(fixture.access.discarded) != 1 || fixture.access.discarded[0].ProviderSubject != "connection-old" {
		t.Fatalf("discarded = %+v, want the closed connection released", fixture.access.discarded)
	}
}

// Any other refresh failure is still the answer, and a resume that works leaves the arrival as it was.
func TestRefreshAccessKeepsOtherOutcomes(t *testing.T) {
	t.Run("other errors", func(t *testing.T) {
		fixture := newRefreshFixture(t)
		fixture.access.refresh = func(PublicAccessInput) (PublicAccessGrant, error) {
			return PublicAccessGrant{}, ErrArrivalUnavailable
		}
		if _, err := fixture.runtime.RefreshAccess(context.Background(), fixture.input(false)); !errors.Is(err, ErrArrivalUnavailable) {
			t.Fatalf("RefreshAccess() error = %v, want ErrArrivalUnavailable", err)
		}
		if len(fixture.access.replaceRequests) != 1 || len(fixture.repository.updates) != 0 {
			t.Fatalf("requests = %v, updates = %d, want one attempt and no update", fixture.access.replaceRequests, len(fixture.repository.updates))
		}
	})
	t.Run("resumed connection", func(t *testing.T) {
		fixture := newRefreshFixture(t)
		fixture.access.refresh = func(PublicAccessInput) (PublicAccessGrant, error) {
			return fixture.grant("connection-old"), nil
		}
		if _, err := fixture.runtime.RefreshAccess(context.Background(), fixture.input(false)); err != nil {
			t.Fatalf("RefreshAccess() error = %v", err)
		}
		if len(fixture.access.replaceRequests) != 1 || len(fixture.repository.updates) != 0 || len(fixture.access.discarded) != 0 {
			t.Fatalf("requests = %v, updates = %d, discarded = %d, want a plain resume", fixture.access.replaceRequests, len(fixture.repository.updates), len(fixture.access.discarded))
		}
	})
	t.Run("a replacement request that finds no connection", func(t *testing.T) {
		fixture := newRefreshFixture(t)
		fixture.access.refresh = func(PublicAccessInput) (PublicAccessGrant, error) {
			return PublicAccessGrant{}, mediaplane.ErrConnectionNotFound
		}
		if _, err := fixture.runtime.RefreshAccess(context.Background(), fixture.input(true)); !errors.Is(err, mediaplane.ErrConnectionNotFound) {
			t.Fatalf("RefreshAccess() error = %v, want ErrConnectionNotFound", err)
		}
		if len(fixture.access.replaceRequests) != 1 {
			t.Fatalf("requests = %v, want exactly one", fixture.access.replaceRequests)
		}
	})
}

type refreshFixture struct {
	runtime    Runtime
	repository *refreshRepository
	access     *refreshAccess
	arrival    Arrival
}

func newRefreshFixture(t *testing.T) *refreshFixture {
	t.Helper()
	ids := make([]utilities.ID, 5)
	for index := range ids {
		id, err := utilities.NewID()
		if err != nil {
			t.Fatal(err)
		}
		ids[index] = id
	}
	arrival := Arrival{
		ArrivalHandle: ids[0], TenantID: ids[1], SpaceID: ids[2], EpisodeID: ids[3], ParticipantID: ids[4],
		ParticipantGeneration: 1, State: ArrivalAdmitted, Provider: PublicProviderChalkSFU, ProviderSubject: "connection-old",
	}
	repository := &refreshRepository{arrival: arrival}
	access := &refreshAccess{}
	runtime, err := NewRuntime(NewService(repository), refreshSpace{}, refreshLifecycle{}, access, refreshAccounts{}, refreshLinks{})
	if err != nil {
		t.Fatal(err)
	}
	return &refreshFixture{runtime: runtime, repository: repository, access: access, arrival: arrival}
}

func (f *refreshFixture) input(replace bool) PublicInviteRefreshInput {
	return PublicInviteRefreshInput{ArrivalHandle: f.arrival.ArrivalHandle.String(), GuestCredential: "guest-credential-0123456789", MediaProof: "media-proof", ReplaceMediaConnection: replace}
}

func (f *refreshFixture) grant(subject string) PublicAccessGrant {
	return PublicAccessGrant{
		TenantID: f.arrival.TenantID, SpaceID: f.arrival.SpaceID, EpisodeID: f.arrival.EpisodeID,
		ParticipantID: f.arrival.ParticipantID, ParticipantGeneration: f.arrival.ParticipantGeneration,
		Provider: f.arrival.Provider, ProviderSubject: subject,
		ClientPayload: PublicAccessClientPayload{ConnectionID: subject, EpisodeRef: "episode-ref"},
	}
}

type refreshRepository struct {
	Repository
	arrival Arrival
	updates []UpdateArrivalStateInput
}

func (r *refreshRepository) GetArrival(context.Context, utilities.ID) (Arrival, error) {
	return r.arrival, nil
}

func (r *refreshRepository) GetArrivalForCredential(context.Context, utilities.ID, []byte) (Arrival, error) {
	return r.arrival, nil
}

func (r *refreshRepository) UpdateArrivalState(_ context.Context, input UpdateArrivalStateInput) (Arrival, error) {
	r.updates = append(r.updates, input)
	next := r.arrival
	next.ProviderSubject = input.ProviderSubject
	return next, nil
}

type refreshAccess struct {
	Access
	refresh         func(PublicAccessInput) (PublicAccessGrant, error)
	replaceRequests []bool
	discarded       []PublicAccessGrant
}

func (a *refreshAccess) RefreshPublicAccess(_ context.Context, input PublicAccessInput) (PublicAccessGrant, error) {
	a.replaceRequests = append(a.replaceRequests, input.ReplaceMediaConnection)
	return a.refresh(input)
}

func (a *refreshAccess) DiscardPublicAccess(_ context.Context, grant PublicAccessGrant) error {
	a.discarded = append(a.discarded, grant)
	return nil
}

type refreshSpace struct{ Space }
type refreshLifecycle struct{ Lifecycle }
type refreshAccounts struct{ Accounts }
type refreshLinks struct{ Links }
