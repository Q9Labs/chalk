package providerbridge

import (
	"context"
	"errors"
	"log/slog"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/provideroperations"
)

// ParticipantCloser closes a Participant's session at the scope's generation or an older one and
// refuses a later create at those. It succeeds when there is none, and returns
// ErrUnsupportedOperation from a node too old to do it.
type ParticipantCloser interface {
	CloseParticipant(context.Context, mediaplane.Scope) error
}

// stopParticipant revokes the sources the operation names and, for a removal, then closes the
// Participant's session. The revoke comes first because it reports the tracks it closed.
func (e SFUExecutor) stopParticipant(ctx context.Context, chalk ChalkNode, input provideroperations.OperationInput) ExecutionResult {
	revoked := e.revokeSources(ctx, chalk, input)
	if input.Effect != provideroperations.EffectRemoveParticipant || !delivered(revoked) {
		return revoked
	}
	return closeRemovedParticipant(ctx, chalk, input, revoked)
}

func delivered(result ExecutionResult) bool {
	return result.Outcome == provideroperations.OutcomeConfirmed || result.Outcome == provideroperations.OutcomeSatisfied
}

// closeRemovedParticipant ends the removed Participant's session, so a client that ignores the
// removal stops receiving too. The
// removal is confirmed only once the revoke and the close are both done. A node that predates the route confirms on the
// revoke alone, because a retry could not close the session there either.
func closeRemovedParticipant(ctx context.Context, chalk ChalkNode, input provideroperations.OperationInput, revoked ExecutionResult) ExecutionResult {
	err := chalk.CloseParticipant(ctx, mediaplane.Scope{
		TenantID: input.TenantID.String(), EpisodeID: input.EpisodeID.String(),
		ParticipantID: input.ParticipantID.String(), Generation: input.ParticipantGeneration,
	})
	if errors.Is(err, mediaplane.ErrUnsupportedOperation) {
		slog.WarnContext(ctx, "SFU node cannot close a removed participant's session", "operation_id", input.OperationID, "effect", input.Effect, "stage", "close_participant", "error_code", "unsupported_effect")
		return revoked
	}
	if err != nil {
		result := providerExecutionFailure(err)
		slog.WarnContext(ctx, "Provider media cleanup failed", "operation_id", input.OperationID, "effect", input.Effect, "stage", "close_participant", "error_code", result.Reason)
		return result
	}
	return revoked
}
