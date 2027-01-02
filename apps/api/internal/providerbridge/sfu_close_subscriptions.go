package providerbridge

import (
	"context"
	"slices"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/provideroperations"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type UnsubscribedSeats interface {
	// UnsubscribedConnection answers the media connection of an active seat whose role does not allow subscribe,
	// and "" for any other seat.
	UnsubscribedConnection(ctx context.Context, tenantID, episodeID, participantID utilities.ID, participantGeneration int64) (string, error)
}

// closeSubscriptions stops every track the seat receives. The role change committed before this operation existed, so
// the signalling route already refuses a new pull; only what was flowing then is left to close. The role is read again
// here, because a seat that got subscribe back in the meantime keeps what it pulled since.
func (e SFUExecutor) closeSubscriptions(ctx context.Context, input provideroperations.OperationInput) ExecutionResult {
	if e.episodes == nil {
		return ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "executor_unavailable"}
	}
	connectionID, err := e.episodes.UnsubscribedConnection(ctx, input.TenantID, input.EpisodeID, input.ParticipantID, input.ParticipantGeneration)
	if err != nil {
		return ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "observation_unavailable"}
	}
	if connectionID == "" {
		return ExecutionResult{Outcome: provideroperations.OutcomeSatisfied}
	}
	provider, _, chalk, result := e.bound(ctx, input)
	if result != nil {
		return *result
	}
	if chalk == nil {
		return ExecutionResult{Outcome: provideroperations.OutcomeSatisfied}
	}
	scope := mediaplane.Scope{
		TenantID: input.TenantID.String(), EpisodeID: input.EpisodeID.String(),
		ParticipantID: input.ParticipantID.String(), Generation: input.ParticipantGeneration,
	}
	session, err := chalk.InspectSession(ctx, mediaplane.InspectSessionRequest{ConnectionID: connectionID, Scope: scope})
	if err != nil {
		return providerExecutionFailure(err)
	}
	received := make([]mediaplane.CloseTrack, 0, len(session.Tracks))
	for _, track := range session.Tracks {
		if track.Location == "remote" {
			received = append(received, mediaplane.CloseTrack{Mid: track.Mid})
		}
	}
	if len(received) == 0 {
		return ExecutionResult{Outcome: provideroperations.OutcomeSatisfied}
	}
	for tracks := range slices.Chunk(received, mediaplane.MaxTracksPerRequest) {
		if _, err := chalk.CloseTracks(ctx, mediaplane.CloseTracksRequest{Provider: provider, ConnectionID: connectionID, Scope: scope, Tracks: tracks, Force: true, ReceiveOnly: true}); err != nil {
			return providerExecutionFailure(err)
		}
	}
	return ExecutionResult{Outcome: provideroperations.OutcomeConfirmed}
}
