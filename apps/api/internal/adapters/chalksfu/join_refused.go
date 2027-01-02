package chalksfu

import (
	"context"
	"errors"
	"net/http"

	"github.com/q9labs/chalk/features/media/sfu/protocol"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// WithMove returns an adapter that places the Episode again when a draining node refuses a join because nobody of the
// Episode is on it any more. move answers the adapter of the Episode's new node.
func (a *Adapter) WithMove(move func(context.Context) (*Adapter, error)) *Adapter {
	moving := *a
	moving.move = move
	return &moving
}

// joinRefused answers a join its node refused: on the Episode's next node when this one drains or the Episode moved
// away under the join, else with what the caller should do about it. When no node takes the Episode the caller waits
// and asks again: a draining node opens as soon as it has restarted.
func (a *Adapter) joinRefused(ctx context.Context, input mediaplane.CreateJoinInput, refusal error) (mediaplane.Join, error) {
	explained := a.explainStale(ctx, refusedForRoom(refusal))
	if a.move == nil || !refusedDraining(refusal) && !errors.Is(explained, mediaplane.ErrBindingStale) {
		return mediaplane.Join{}, explained
	}
	next, err := a.move(ctx)
	if errors.Is(err, mediaplane.ErrRecoveryRefused) {
		return mediaplane.Join{}, &mediaplane.CapacityWaitError{RetryAfter: joinRoomWait, Err: errors.Join(err, refusal)}
	}
	if err != nil {
		return mediaplane.Join{}, errors.Join(err, refusal)
	}
	return next.CreateJoin(ctx, input)
}

// explainStale turns a node's stale-generation refusal of a create into the binding's retry error
// when the Episode has moved: the node refuses the join because it retired the allocation the join
// was issued under, and the caller should retry under the current binding. The same refusal for an
// Episode that has not moved is a stale Participant generation, which stays as it is.
func (a *Adapter) explainStale(ctx context.Context, err error) error {
	if a.fence == nil || !errors.Is(err, errStaleGeneration) {
		return err
	}
	if fenceErr := a.fence(ctx); fenceErr != nil {
		return errors.Join(fenceErr, err)
	}
	return err
}

// retryable reports whether the same call may pass a moment later. A draining node keeps refusing until it restarts.
func retryable(status int, payload []byte) bool {
	switch status {
	case http.StatusBadGateway, http.StatusGatewayTimeout:
		return true
	case http.StatusServiceUnavailable:
		return !refusedDraining(classify(status, payload))
	}
	return false
}

func refusedDraining(err error) bool {
	upstream, ok := mediaplane.UpstreamOf(err)
	return ok && upstream.UpstreamCode() == protocol.CodeDraining
}
