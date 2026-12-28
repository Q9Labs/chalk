package mediaplane

import (
	"context"
	"fmt"
)

type operatorNodeKey struct{}

// WithOperatorNode records the Chalk SFU node an operator asked for, so an Episode the request starts runs on that node
// or not at all. Only a request that proved it comes from an operator may carry it.
func WithOperatorNode(ctx context.Context, node string) context.Context {
	return context.WithValue(ctx, operatorNodeKey{}, node)
}

// OperatorNode is the node WithOperatorNode recorded, or empty.
func OperatorNode(ctx context.Context) string {
	node, _ := ctx.Value(operatorNodeKey{}).(string)
	return node
}

// OperatorNodeRefusal is the error for an Episode whose operator node could not take it. It is not an ErrPlacementRefused:
// other nodes may have room, so the refusal is no demand for the window controller to add a node for.
func (placement Placement) OperatorNodeRefusal(node string) error {
	return fmt.Errorf("%w: the operator's node %s cannot take the Episode: %s", ErrPlaneUnavailable, node, placement.Reason)
}
