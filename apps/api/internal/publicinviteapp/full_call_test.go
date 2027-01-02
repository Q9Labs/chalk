package publicinviteapp

import (
	"context"
	"errors"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/accessgrants"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/publicinvites"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/synctokens"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// refusedCall is a call whose node refuses every join with refusal. It records the seats given back.
type refusedCall struct {
	mediaplane.Plane
	joined   episodes.PublicJoinResult
	joinErr  error
	refusal  error
	released []episodes.PublicLeaveInput
}

func (c *refusedCall) JoinPublic(context.Context, episodes.PublicJoinInput) (episodes.PublicJoinResult, error) {
	return c.joined, c.joinErr
}

func (c *refusedCall) FindPublic(context.Context, episodes.PublicAccessInput) (episodes.PublicJoinResult, error) {
	return c.joined, c.joinErr
}

func (c *refusedCall) LeavePublic(ctx context.Context, input episodes.PublicLeaveInput) (episodes.PublicLeaveResult, error) {
	c.released = append(c.released, input)
	return episodes.PublicLeaveResult{}, ctx.Err()
}

func (c *refusedCall) WaitPublicParticipantReady(context.Context, episodes.PublicParticipantKey) (episodes.PublicJoinResult, error) {
	return c.joined, nil
}

func (c *refusedCall) EnsureEpisode(_ context.Context, input mediaplane.EnsureEpisodeInput) (mediaplane.Episode, error) {
	return mediaplane.Episode{Provider: mediaplane.ProviderChalkSFU, Ref: input.EpisodeKey}, nil
}

func (c *refusedCall) CreateJoin(context.Context, mediaplane.CreateJoinInput) (mediaplane.Join, error) {
	return mediaplane.Join{}, c.refusal
}

func (c *refusedCall) ResolveEpisode(context.Context, tenants.Tenant, spaces.Space, utilities.ID) (*mediaplane.Service, error) {
	service := mediaplane.NewServiceForProvider(mediaplane.ProviderChalkSFU, c)
	return &service, nil
}

func (c *refusedCall) GetTenant(_ context.Context, id utilities.ID) (tenants.Tenant, error) {
	return tenants.Tenant{ID: id}, nil
}

func (c *refusedCall) GetSpace(_ context.Context, tenantID, spaceID utilities.ID) (spaces.Space, error) {
	return spaces.Space{ID: spaceID, TenantID: tenantID}, nil
}

func (c *refusedCall) IssueForParticipant(context.Context, synctokens.SubjectKey, bool) (synctokens.Token, error) {
	return synctokens.Token{}, errors.New("a refused join needs no sync token")
}

func (c *refusedCall) Issue(context.Context, accessgrants.Subject) (accessgrants.MediaCredential, error) {
	return accessgrants.MediaCredential{}, errors.New("a refused join needs no media token")
}

func (c *refusedCall) IssueTelemetry(context.Context, accessgrants.Subject) (accessgrants.TelemetryCredential, error) {
	return accessgrants.TelemetryCredential{}, errors.New("a refused join needs no telemetry token")
}

func (c *refusedCall) Verify(context.Context, string) (accessgrants.Subject, error) {
	return accessgrants.Subject{}, nil
}

func newRefusedCall(t *testing.T, refusal error) (*refusedCall, publicinvites.Access, publicinvites.Arrival) {
	t.Helper()
	id := func() utilities.ID {
		value, err := utilities.NewID()
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	arrival := publicinvites.Arrival{ArrivalHandle: id(), TenantID: id(), SpaceID: id(), IdentityMode: publicinvites.IdentityGuest, DisplayName: "Ada", IdempotencyKey: "first-try", State: publicinvites.ArrivalPending}
	participant := episodes.Participant{ID: id(), TenantID: arrival.TenantID, SpaceID: arrival.SpaceID, EpisodeID: id(), Generation: 3}
	call := &refusedCall{refusal: refusal, joined: episodes.PublicJoinResult{
		Episode: episodes.Episode{ID: participant.EpisodeID}, Participant: participant, Intent: episodes.Intent{RequestKey: arrival.IdempotencyKey},
	}}
	port, err := NewAccessPort(AccessConfig{Episodes: call, Spaces: call, Tenants: call, MediaResolver: call, SyncTokens: call, MediaTokens: call, MediaProof: call, ManagedTenantID: arrival.TenantID})
	if err != nil {
		t.Fatal(err)
	}
	return call, port, arrival
}

// A person the full call refuses already has a seat that everyone in the call sees. It is given back, even when the
// visitor has closed the page.
func TestAFullCallGivesBackTheSeatOfThePersonItRefuses(t *testing.T) {
	approved := &publicinvites.AdmissionBinding{}
	for name, admission := range map[string]*publicinvites.AdmissionBinding{"open call": nil, "approved by the host": approved} {
		t.Run(name, func(t *testing.T) {
			call, port, arrival := newRefusedCall(t, mediaplane.ErrEpisodeFull)
			if admission != nil {
				call.joined.Intent.RequestKey = "the host's approval"
			}
			ctx, closePage := context.WithCancel(t.Context())
			closePage()
			_, err := port.GrantPublicAccess(ctx, publicinvites.PublicAccessInput{Arrival: arrival, Admission: admission, MediaClients: mediaplane.AllClientProviders()})
			if !errors.Is(err, mediaplane.ErrEpisodeFull) || errors.Is(err, context.Canceled) {
				t.Fatalf("err %v, want only that the call is full", err)
			}
			seat := call.joined.Participant
			if len(call.released) != 1 || call.released[0].ParticipantID != seat.ID || call.released[0].ParticipantGeneration != seat.Generation || call.released[0].EpisodeID != seat.EpisodeID {
				t.Fatalf("released %+v, want the seat %s", call.released, seat.ID)
			}
		})
	}
}

// A member's second tab shares the seat of the first, which may be in the call. A call that only waits for room keeps the
// seat for the next try.
func TestASeatThatMayStillBeUsedIsKept(t *testing.T) {
	t.Run("another tab's seat", func(t *testing.T) {
		call, port, arrival := newRefusedCall(t, mediaplane.ErrEpisodeFull)
		call.joined.Intent.RequestKey = "the other tab"
		_, err := port.GrantPublicAccess(t.Context(), publicinvites.PublicAccessInput{Arrival: arrival, MediaClients: mediaplane.AllClientProviders()})
		if !errors.Is(err, mediaplane.ErrEpisodeFull) || len(call.released) != 0 {
			t.Fatalf("err %v, released %+v, want a full call and no release", err, call.released)
		}
	})
	t.Run("waiting for room", func(t *testing.T) {
		call, port, arrival := newRefusedCall(t, &mediaplane.CapacityWaitError{Err: errors.New("node full")})
		_, err := port.GrantPublicAccess(t.Context(), publicinvites.PublicAccessInput{Arrival: arrival, MediaClients: mediaplane.AllClientProviders()})
		if !errors.Is(err, mediaplane.ErrCapacityWait) || len(call.released) != 0 {
			t.Fatalf("err %v, released %+v, want a wait and no release", err, call.released)
		}
	})
}

// A repeated request finds the seat given back, and is told to arrive again instead of failing with a 500.
func TestARepeatOfARefusedArrivalIsToldToArriveAgain(t *testing.T) {
	call, port, arrival := newRefusedCall(t, mediaplane.ErrEpisodeFull)
	call.joinErr = episodes.ErrParticipantNotActive
	_, err := port.GrantPublicAccess(t.Context(), publicinvites.PublicAccessInput{Arrival: arrival, MediaClients: mediaplane.AllClientProviders()})
	if !errors.Is(err, publicinvites.ErrArrivalUnavailable) {
		t.Fatalf("err %v, want an unavailable arrival", err)
	}
}
