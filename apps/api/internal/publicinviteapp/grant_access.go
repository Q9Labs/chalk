package publicinviteapp

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/publicinvites"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// releaseRefusedSeatTimeout bounds how long a refused person waits for their seat to be given back.
const releaseRefusedSeatTimeout = 5 * time.Second

func (a accessPort) GrantPublicAccess(ctx context.Context, input publicinvites.PublicAccessInput) (publicinvites.PublicAccessGrant, error) {
	arrival := input.Arrival
	// An authenticated arrival can collect its approved grant before it has a
	// media proof. Reuse the admitted Participant and provider connection.
	if arrival.State == publicinvites.ArrivalAdmitted {
		return a.resumePublicAccess(ctx, arrival, input.MediaClients, false)
	}
	var result episodes.PublicJoinResult
	var err error
	if input.Admission != nil {
		result, err = a.episodes.FindPublic(ctx, episodes.PublicAccessInput{
			TenantID: arrival.TenantID, SpaceID: arrival.SpaceID, AccountID: arrival.AccountID,
			IdentityMode: string(arrival.IdentityMode), EpisodeID: input.Admission.EpisodeID,
			ParticipantID: input.Admission.ParticipantID, ParticipantGeneration: input.Admission.ParticipantGeneration,
		})
		if errors.Is(err, episodes.ErrEpisodeNotActive) || errors.Is(err, episodes.ErrEpisodeNotFound) || errors.Is(err, episodes.ErrParticipantNotActive) {
			return publicinvites.PublicAccessGrant{}, publicinvites.ErrArrivalUnavailable
		}
	} else {
		pendingArrivalID := utilities.ID{}
		if input.RequireAdmission != "" {
			pendingArrivalID = arrival.ArrivalHandle
		}
		role := input.Role
		if role == "" {
			role = publicinvites.PublicRoleCollaborator
		}
		result, err = a.episodes.JoinPublic(ctx, episodes.PublicJoinInput{
			PendingArrivalID: pendingArrivalID,
			AdmissionMode:    string(input.RequireAdmission),
			TenantID:         arrival.TenantID, SpaceID: arrival.SpaceID, AccountID: arrival.AccountID,
			IdentityMode: string(arrival.IdentityMode), DisplayName: arrival.DisplayName,
			Role:    role,
			Request: episodes.Request{Key: arrival.IdempotencyKey, Fingerprint: arrival.IdempotencyFingerprint},

			MediaClients: input.MediaClients,
		})
		if errors.Is(err, episodes.ErrParticipantNotActive) {
			// A repeated request whose seat was given back, such as one the full call refused, needs a new arrival.
			return publicinvites.PublicAccessGrant{}, publicinvites.ErrArrivalUnavailable
		}
	}
	if err != nil {
		return publicinvites.PublicAccessGrant{}, err
	}
	ready, err := a.waitReady(ctx, result)
	if err != nil {
		return publicinvites.PublicAccessGrant{}, err
	}
	grant, err := a.issue(ctx, arrival, ready, input.MediaClients, false, false)
	// The seat is this arrival's when a host approved it or this request made it. A member's other tab may hold theirs.
	ownsSeat := input.Admission != nil || result.Intent.RequestKey == arrival.IdempotencyKey
	if errors.Is(err, mediaplane.ErrEpisodeFull) && ownsSeat {
		return publicinvites.PublicAccessGrant{}, errors.Join(err, a.releaseRefusedSeat(ctx, arrival, ready.Participant))
	}
	return grant, err
}

// releaseRefusedSeat gives back the seat of a person the full call refused, so nobody in the call sees them as joined.
// It outlives the request: a visitor who closed the page must not keep the seat.
func (a accessPort) releaseRefusedSeat(ctx context.Context, arrival publicinvites.Arrival, participant episodes.Participant) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), releaseRefusedSeatTimeout)
	defer cancel()
	_, err := a.episodes.LeavePublic(ctx, episodes.PublicLeaveInput{
		TenantID: participant.TenantID, SpaceID: participant.SpaceID, EpisodeID: participant.EpisodeID,
		ParticipantID: participant.ID, ParticipantGeneration: participant.Generation,
		Request: episodes.Request{Key: "public-full-" + arrival.ArrivalHandle.String(), Fingerprint: arrival.IdempotencyFingerprint},
	})
	if err != nil {
		return fmt.Errorf("release the seat of a person the full call refused: %w", err)
	}
	return nil
}
