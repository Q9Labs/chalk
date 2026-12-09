package chalksfu

import (
	"context"
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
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

// StandingAvailability counts standing nodes that would refuse a new class: draining, guarded by their host, not ready,
// or not answering. A draining or guarded node that answered still serves the classes bound to the boot it answered from.
func (c WindowControl) StandingAvailability(ctx context.Context) sfufleet.StandingObservation {
	observation := sfufleet.StandingObservation{Total: len(c.standing)}
	for _, node := range c.standing {
		var ready struct {
			Draining        *bool  `json:"draining"`
			NodeIncarnation string `json:"nodeIncarnation"`
			PacketBudget    int    `json:"packetBudget"`
			ReservedPackets int    `json:"reservedPackets"`
			Host            struct {
				AdmissionReason string `json:"admissionReason"`
			} `json:"host"`
		}
		status, err := node.readReady(ctx, &ready)
		answered := err == nil && ready.Draining != nil
		if answered && status == http.StatusOK && !*ready.Draining && ready.Host.AdmissionReason == "" {
			observation.PacketBudget += max(0, ready.PacketBudget)
			observation.ReservedPackets += max(0, ready.ReservedPackets)
			continue
		}
		observation.Unavailable++
		// A draining or guarded node says so and keeps its classes; a node that is not ready or silent proves neither.
		if answered && (*ready.Draining || ready.Host.AdmissionReason != "") && mediaplane.ValidIncarnation(ready.NodeIncarnation) {
			observation.Serving = append(observation.Serving, sfufleet.NodeBoot{Node: node.node, Incarnation: ready.NodeIncarnation})
		}
	}
	return observation
}
