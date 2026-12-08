package chalksfu

import (
	"slices"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// Place picks the node for a new Episode. Primaries are tried first, in
// configuration order, and a standby only when no primary can take it (silent,
// draining, host-guard closed or out of budget). Only a node whose last answer showed a wire
// protocol of at least minNodeProtocol is eligible, so no Episode is bound to a node that is old
// or has not answered yet. A node qualifies when that holds, its last probe is fresh and ready,
// and it has packet budget left for a new Episode, after the Episodes this process placed there
// in the last inflightTTL, so concurrent creations do not all pin to the last slot, even across
// a probe that does not show them yet. A standby counts only the degraded budget it is configured
// with. While window nodes are present, prefer the primary with most room to
// spread a batch of new classes whose first joins do not yet reserve their
// full shape. Otherwise the first qualifying primary wins. Standbys are a fallback.
//
// A booked class grows after its first join, so the demand sizes it: a node qualifies when it has
// room for the whole booked roster, after the rosters still due on calls placed recently (the
// demand's promises). When no node has that room the class goes where its first join fits, as
// before, unless a window node is booting: then it is refused, the caller retries, and it starts on
// the new node instead of crowding one its latecomers would find full.
//
// A node whose protocol is below minNodeProtocol, or that has not yet answered a probe, never
// takes a new Episode. When no node qualifies, every node would refuse the Episode, so room is
// false, no node is named, and the caller refuses the Episode.
// The reason says why: a node that takes new Episodes was full, else a node's host guard refused
// them (spare budget or not), else every answering node was draining, else
// overflow_node_protocol_too_old when some node is known to be old, else overflow_node_unavailable.
//
// It reads the last probes and does no I/O, because Episode creation calls it inside a database
// transaction.
func (f *Fleet) Place(demand mediaplane.PlacementDemand) (placement mediaplane.Placement, room bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	selection := f.selectPlacement(demand)
	chosen := selection.chosen()
	if chosen.placement.Node == "" {
		return selection.overflow(), false
	}
	if chosen.placement.Short && demand.StartingWindowNodes > 0 {
		// A window node is booting. The caller retries a refusal, so the class waits for it
		// instead of starting on a node its latecomers would find full.
		return mediaplane.Placement{Reason: mediaplane.PlacementOverflowNoRoom, Expected: demand.Expected, Short: true}, false
	}
	f.inflight[chosen.placement.Node] = append(f.inflight[chosen.placement.Node], inflightPlacement{at: time.Now(), episodeID: demand.EpisodeID, packets: chosen.need})
	return chosen.placement, true
}

// inflightPlacement is an Episode this process placed on a node, counted against the node's room
// until a probe shows its reservation. packets is what it was placed for; zero means a first join.
type inflightPlacement struct {
	at        time.Time
	episodeID string
	packets   int
}

type placementSelection struct {
	// sized is the best node with room for the whole booked roster; short the best one with room
	// only for a first join, used when no node has room for the roster.
	sized, short placementCandidate
	answering    bool
	full         bool
	guarded      bool
	tooOld       bool
}

type placementCandidate struct {
	placement mediaplane.Placement
	room      int
	need      int
}

func (selection placementSelection) chosen() placementCandidate {
	if selection.sized.placement.Node != "" {
		return selection.sized
	}
	return selection.short
}

func (f *Fleet) selectPlacement(demand mediaplane.PlacementDemand) placementSelection {
	var selection placementSelection
	promised, counted := f.promisedPackets(demand)
	for _, node := range f.placementOrder {
		standby := f.standbys[node.node]
		if standby && selection.sized.placement.Node != "" {
			break
		}
		selection.consider(f, node, standby, demand, promised[node.node], counted)
		if selection.sized.placement.Node != "" && (standby || len(f.windows) == 0) {
			break
		}
	}
	return selection
}

// promisedPackets is, by node, the room recently placed booked calls still need for their roster
// to join, and the Episodes it counts, whose in-flight charge it replaces. It holds f.mu.
func (f *Fleet) promisedPackets(demand mediaplane.PlacementDemand) (map[string]int, map[string]bool) {
	promised, counted := map[string]int{}, map[string]bool{}
	for _, promise := range demand.Promises {
		load, probed := f.loads[promise.Node]
		if !probed || promise.EpisodeID == demand.EpisodeID {
			continue
		}
		promised[promise.Node] += max(0, load.size(promise.Expected)-load.reserved(promise.Live))
		counted[promise.EpisodeID] = true
	}
	return promised, counted
}

func (selection *placementSelection) consider(f *Fleet, node *Adapter, standby bool, demand mediaplane.PlacementDemand, promised int, counted map[string]bool) {
	switch f.verdicts[node.node] {
	case verdictTooOld:
		selection.tooOld = true
		return
	case verdictUnknown:
		return
	}
	load, probed := f.loads[node.node]
	if !probed || time.Since(load.at) > probeFreshness {
		return
	}
	selection.answering = true
	// free is the room the node has now; promised room is only kept for latecomers, so it decides
	// where a booked class fits whole but never refuses a first join the node has room for.
	free := load.room - f.inflightPackets(node.node, load, counted)
	unpromised := free - promised
	need := load.size(demand.Expected)
	switch {
	case load.Draining:
	case load.hostGuard:
		selection.guarded = true
	case free < load.episode:
		selection.full = true
	default:
		reason := mediaplane.PlacementPrimary
		if standby {
			reason = mediaplane.PlacementStandby
		}
		candidate := placementCandidate{
			placement: mediaplane.Placement{Node: node.node, Incarnation: load.incarnation, Reason: reason, Expected: demand.Expected},
			room:      unpromised,
			need:      need,
		}
		if unpromised >= need {
			if selection.sized.placement.Node == "" || unpromised > selection.sized.room {
				selection.sized = candidate
			}
			return
		}
		candidate.placement.Short, candidate.need = true, load.episode
		if selection.short.placement.Node == "" || unpromised > selection.short.room {
			selection.short = candidate
		}
	}
}

// nodeLoad is a node's last answered probe. A silent node has none. A draining node has one with
// Draining set, so placement skips it, and is told apart from a silent node.
type nodeLoad struct {
	room        int   // packets/s of budget left at the probe, below the standby cap on a standby
	episode     int   // packets/s a new Episode reserves
	sizes       []int // packets/s an Episode reserves at each size, entry i for i+1 Participants; empty on an older node
	hostGuard   bool  // the node's host guard refuses new Episodes, whatever budget is left
	incarnation string
	NodeHealth
	at time.Time
}

// size is what an Episode of that many Participants reserves on the node. A node that predates the
// size table, and an unbooked or two-person call, reserve the first join's room.
func (load nodeLoad) size(participants int) int {
	if participants <= 2 || len(load.sizes) == 0 {
		return load.episode
	}
	return max(load.sizes[min(participants, len(load.sizes))-1], load.episode)
}

// reserved is what an Episode with that many live Participants reserves now: nothing before its
// first join, then at least the first join's room.
func (load nodeLoad) reserved(live int) int {
	if live <= 0 {
		return 0
	}
	return load.size(live)
}

func (selection placementSelection) overflow() mediaplane.Placement {
	none := mediaplane.Placement{Reason: mediaplane.PlacementOverflowNodeUnavailable}
	switch {
	case selection.full:
		none.Reason = mediaplane.PlacementOverflowNoRoom
	case selection.guarded:
		none.Reason = mediaplane.PlacementOverflowHostGuard
	case selection.answering:
		none.Reason = mediaplane.PlacementOverflowDraining
	case selection.tooOld:
		none.Reason = mediaplane.PlacementOverflowNodeProtocol
	}
	return none
}

// inflightPackets is the room this process gave Episodes on a node less than inflightTTL ago,
// leaving out those the demand's promises already count, and forgets older ones. It holds f.mu.
func (f *Fleet) inflightPackets(node string, load nodeLoad, counted map[string]bool) int {
	live := slices.DeleteFunc(f.inflight[node], func(placed inflightPlacement) bool { return time.Since(placed.at) > inflightTTL })
	f.inflight[node] = live
	total := 0
	for _, placed := range live {
		if placed.episodeID != "" && counted[placed.episodeID] {
			continue
		}
		total += max(placed.packets, load.episode)
	}
	return total
}
