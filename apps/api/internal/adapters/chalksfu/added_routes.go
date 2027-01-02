package chalksfu

import (
	"context"
	"errors"
	"fmt"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// Routes that a node built before them does not have. The API may reach such a node during an
// upgrade, so each answers ErrUnsupportedOperation there instead of a failure.

// CloseParticipant closes the Participant's session on the node and fences its generation.
func (a *Adapter) CloseParticipant(ctx context.Context, scope mediaplane.Scope) error {
	return unsupportedWhenMissing(a.call(ctx, protocol.RouteParticipantsRemove, protocol.RemoveParticipantRequest{Scope: wireScopeOf(scope)}, nil))
}

// LeasePass tells the node that a renewal pass was complete. A 404 comes from a node that predates
// the route and needs no pass.
func (a *Adapter) LeasePass(ctx context.Context) error {
	return unsupportedWhenMissing(a.call(ctx, protocol.RouteLeasesPass, protocol.LeasePassRequest{}, nil))
}

// unsupportedWhenMissing reads a 404 from a route that never answers one itself as a node that
// predates the route.
func unsupportedWhenMissing(err error) error {
	if errors.Is(err, mediaplane.ErrConnectionNotFound) {
		return fmt.Errorf("%w: %w", mediaplane.ErrUnsupportedOperation, err)
	}
	return err
}
