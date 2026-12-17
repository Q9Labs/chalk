package sfufleet

import (
	"context"
	"net/netip"
	"time"
)

type Phase string

const (
	Starting Phase = "starting"
	Serving  Phase = "serving"
	Draining Phase = "draining"
	Deleting Phase = "deleting"
	Deleted  Phase = "deleted"
)

// Node is one window node as the journal records it. Region is the window region it runs in, empty for a node
// created while the controller ran one region (the home region).
type Node struct {
	ID               string
	Region           string
	ProviderID       int64
	Address          netip.Addr
	Phase            Phase
	CreatedAt        time.Time
	EmptySince       time.Time
	EmptyIncarnation string
}

type Route struct {
	ID        string
	Region    string
	Address   netip.Addr
	Accepting bool
}

type Snapshot struct {
	ObservedAt time.Time
	Demand     Demand
	Nodes      []Node // oldest first, excluding deleted rows
	NodeTime   time.Duration
}

type Store interface {
	Load(ctx context.Context, application string, lookahead time.Duration) (Snapshot, error)
	// Reserve journals a new node in region before the provider is asked for it.
	Reserve(ctx context.Context, application, id, region string, maxNodes int) error
	Save(ctx context.Context, id string, from Phase, next Node) error
	Unbound(ctx context.Context, id string) (bool, error)
	ForgetIntent(ctx context.Context, id string) error
	// RecordGrowth publishes whether a call that finds no room will get some soon, for the API to tell a call to
	// wait instead of refusing it.
	RecordGrowth(ctx context.Context, application string, observedAt time.Time, canGrow bool) error
}

type Droplet struct {
	ID       int64
	Address  netip.Addr
	Active   bool
	Outdated bool
}

// Provider launches and finds window nodes by name in a region: a node's Region, empty meaning the home region.
type Provider interface {
	Create(ctx context.Context, name, region string) (providerID int64, possiblyCreated bool, err error)
	Observe(ctx context.Context, name, region string) (Droplet, bool, error)
	Inspect(ctx context.Context, name, region string, providerID int64) (Droplet, bool, error)
	Destroy(ctx context.Context, name, region string, providerID int64) error
}

// Why the controller drains a serving node. The first three come from the node's own answer; DrainAge means the
// node reached MaxWindowNodeAge; DrainExcess means the plan needs fewer nodes than are serving.
const (
	DrainProtocol     = "protocol"
	DrainRevision     = "revision"
	DrainPacketBudget = "packet_budget"
	DrainAge          = "age"
	DrainExcess       = "excess"
)

// MaxWindowNodeAge is how long a window node takes new Episodes. The identity of the capture worker beside it lasts a
// week, so an older node drains like an incompatible one, is never reopened, and is replaced while its live Episodes
// still have a day to end.
const MaxWindowNodeAge = 6 * 24 * time.Hour

type Health struct {
	Incarnation string
	Admission   bool
	// Incompatible is empty when the node can serve, or DrainProtocol, DrainRevision or DrainPacketBudget.
	Incompatible string
	// Revision is the build the node runs and ControllerRevision the build this controller makes nodes at, as
	// commit ids, so a drain line can say which side is stale.
	Revision           string
	ControllerRevision string
	Draining           bool
	Allocations        int
	CleanupDebt        int
	// Budget and Reserved are the node's packets/s budget and what of it a new class cannot use now
	// (protocol.ReadyResponse.Taken), and Sizes its episodePackets table.
	Budget   int
	Reserved int
	Sizes    []int
}

type Control interface {
	Observe(context.Context, netip.Addr) (Health, error)
	SetDrain(context.Context, netip.Addr, string, bool) error
}
