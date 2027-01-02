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

// Node is one window node as the journal records it.
type Node struct {
	ID               string
	ProviderID       int64
	Address          netip.Addr
	Phase            Phase
	CreatedAt        time.Time
	EmptySince       time.Time
	EmptyIncarnation string
	// Region is where the Droplet runs; empty is the controller's home region, which a demand node records only when
	// the controller opens windows in more than one (see journalRegion). Standing marks a node the controller
	// keeps serving in Region whatever the demand (see keepStanding).
	Region   string
	Standing bool
}

// Route is a window node as the API places on it. A standing one ranks with the static standing nodes by its region.
type Route struct {
	ID        string
	Address   netip.Addr
	Accepting bool
	Region    string
	Standing  bool
}

type Snapshot struct {
	ObservedAt time.Time
	Demand     Demand
	Nodes      []Node // oldest first, excluding deleted rows
	NodeTime   time.Duration
}

type Store interface {
	Load(ctx context.Context, application string, lookahead time.Duration) (Snapshot, error)
	// Reserve journals the intent to create node (its ID, Region and Standing) while fewer than maxNodes nodes of its
	// kind, standing or not, are live.
	Reserve(ctx context.Context, application string, node Node, maxNodes int) error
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

type Provider interface {
	// Create launches the Droplet of a node ID in a region; an empty region is the controller's own.
	Create(ctx context.Context, id, region string) (providerID int64, possiblyCreated bool, err error)
	Observe(context.Context, string) (Droplet, bool, error)
	Inspect(context.Context, string, int64) (Droplet, bool, error)
	Destroy(context.Context, string, int64) error
}

// Why the controller drains a serving node. The first three come from the node's own answer; DrainAge means the
// node reached MaxWindowNodeAge; DrainExcess means the plan needs fewer nodes than are serving. DrainReplaced means a
// standing node's replacement in its region serves, and DrainLost that a standing node stopped answering while
// another in its region serves.
const (
	DrainProtocol     = "protocol"
	DrainRevision     = "revision"
	DrainPacketBudget = "packet_budget"
	DrainAge          = "age"
	DrainExcess       = "excess"
	DrainReplaced     = "replaced"
	DrainLost         = "lost"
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
