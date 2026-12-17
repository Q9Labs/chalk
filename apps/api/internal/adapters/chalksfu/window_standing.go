package chalksfu

import (
	"context"
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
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

// StandingSupply reads each standing node's /readyz for the window plan. A node that answers ready, not draining and
// with its host guard open admits new classes at its budget less what it reserves; one that answered otherwise
// supplies no room but still serves the classes bound to the boot it answered from; a silent node supplies nothing.
func (c WindowControl) StandingSupply(ctx context.Context) []sfufleet.Supply {
	supply := make([]sfufleet.Supply, 0, len(c.standing))
	for _, node := range c.standing {
		var ready struct {
			protocol.ReadyResponse
			Draining *bool `json:"draining"`
		}
		status, err := node.readReady(ctx, &ready)
		answered := err == nil && ready.Draining != nil && mediaplane.ValidIncarnation(ready.NodeIncarnation)
		entry := sfufleet.Supply{Boot: sfufleet.NodeBoot{Node: node.node}, Region: node.region, Answered: answered}
		if answered {
			entry.Boot.Incarnation, entry.Budget, entry.Reserved, entry.Sizes = ready.NodeIncarnation, ready.PacketBudget, ready.Taken(), ready.EpisodePackets
			entry.Admitting = status == http.StatusOK && !*ready.Draining && ready.Host.AdmissionReason == "" && ready.Protocol >= minNodeProtocol
		}
		supply = append(supply, entry)
	}
	return supply
}
