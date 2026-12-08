package chalksfu

import (
	"context"
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/config"
)

// WithStanding has the window controller watch the always-on nodes too, so their drains count against standing
// capacity. They use the same mTLS identity as window nodes.
func (c WindowControl) WithStanding(sfu config.ChalkSFUConfig, nodes []config.ChalkSFUNode) (WindowControl, error) {
	standing := make([]*Adapter, 0, len(nodes))
	for _, node := range nodes {
		adapter, err := newAdapter(sfu, node, c.client)
		if err != nil {
			return WindowControl{}, err
		}
		standing = append(standing, adapter)
	}
	c.standing = standing
	return c, nil
}

// StandingAvailability counts standing nodes that would refuse a new class: draining, not ready, or not answering.
func (c WindowControl) StandingAvailability(ctx context.Context) (unavailable, total int) {
	for _, node := range c.standing {
		var ready struct {
			Draining *bool `json:"draining"`
		}
		status, err := node.readReady(ctx, &ready)
		if err != nil || status != http.StatusOK || ready.Draining == nil || *ready.Draining {
			unavailable++
		}
	}
	return unavailable, len(c.standing)
}
