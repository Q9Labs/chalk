package chalksfu

import (
	"slices"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// Place picks the node for a new Episode from the nodes with room for the class at its expected
// size, in the region nearest the caller's country first (see regionRanks): when no node there holds
// the class, or none there is a candidate, the next nearest region is tried, so a full or failed region
// never refuses a call another region has room for. Within a region, a booked class takes the best fit, the node with the least room left, so known classes pack
// onto busy nodes and a large booked class still finds a whole node. An unbooked class's size is a
// guess, so it takes the node with the most room: packed onto the busiest node, classes that grow
// past the guess are refused there while another node sits empty. Its region preference holds only
// while the node keeps spareRoom after the guess; a nearer node past that ranks with the rest, by room. It takes a window node only when
// no standing node holds it, so idle window nodes still empty and drain, except that a window node that names its
// region (one a multi-region window controller opened) beats a standing node in a farther region: a Saudi call takes
// a fra1 window node before a sgp1 standing node, and a fra1 standing node before either. Room is the node's packet
// budget less what it reserves at its last probe and less what this process placed there since (see
// charged). A class is sized at request.ExpectedSize() Participants with the node's own
// episodePackets table. Ties go to the earlier node in placement order: standing nodes in
// configuration order, then accepting window nodes, so window nodes empty first.
//
// Only a node whose last answer showed a wire protocol of at least minNodeProtocol, that answered
// within probeFreshness, is not draining and whose host guard is open is a candidate.
//
// When no candidate has room for the expected size, the class starts where its first join fits,
// picked the same way, and the placement is short: the caller logs it and the window
// controller sizes its fleet from the live class's expected size. When no candidate has room even
// for a first join, room is false, no node is named, and the caller refuses the Episode. The reason
// says why: a node that takes new Episodes was full, else a node's host guard refused them (spare
// budget or not), else every answering node was draining, else overflow_node_protocol_too_old when
// some node is known to be old, else overflow_node_unavailable. When the window controller is
// adding room, a full, guarded or draining fleet answers capacity_wait instead, with the wait (see waitFor).
//
// A booked class is charged its full reservation at once, so concurrent creations spread before
// any probe shows them, and an Episode with an ID gets a node hold of that size (see holdPlacement),
// which every API replica then reads in the node's reservedPackets. An unbooked class's size is a
// guess, so the node holds only its first join, for inflightTTL: a hold is room the node refuses
// everyone else, and three guessed holds on a 36,000 node would turn away a fourth Episode's first
// join. Its guessed growth is charged softly instead, for growthTTL: later classes count it when they
// look for a node with room for their expected size, so a booked class does not take the room an
// unbooked class needs to grow, but a first join never does. A short placement is charged and held as
// its first join, since the node cannot hold more. A request that names a node considers it alone.
//
// It reads the last probes and does no I/O of its own, because Episode creation calls it inside a
// database transaction; the hold is sent in the background.
func (f *Fleet) Place(request mediaplane.PlacementRequest) (placement mediaplane.Placement, room bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	expected := request.ExpectedSize()
	rank := f.regionRanks(request.Country)
	selection := f.selectPlacement(expected, request.Expected == 0, request.Node, rank)
	if selection.node == nil {
		refused := f.refusal(selection, time.Now())
		refused.Region = f.nearestRegion(rank)
		return refused, false
	}
	placement = mediaplane.Placement{Node: selection.node.node, Incarnation: selection.load.incarnation, Reason: mediaplane.PlacementPrimary, Expected: expected, Region: selection.node.region}
	placement.Short = selection.short
	entry := &charge{at: time.Now(), packets: selection.load.episode, firstJoin: selection.load.episode}
	f.inflight[placement.Node] = append(f.inflight[placement.Node], entry)
	held, ttl := 1, inflightTTL
	switch {
	case selection.short:
	case request.Expected == 0:
		entry.growth = selection.load.reservation(expected) - entry.packets
	default:
		entry.packets = selection.load.reservation(expected)
		held, ttl = expected, protocol.MaxReservationTTLSeconds*time.Second
	}
	if request.EpisodeID != "" && selection.load.maxParticipants() > 0 {
		go f.holdPlacement(selection.node, request, held, ttl, entry)
	}
	return placement, true
}

// charge is what this process placed on a node and the node may not show yet. heldAt is when the
// node acknowledged the placement's hold; a probe read after that shows the hold, so the charge
// stops counting there. A node that refuses the hold may not show even the first join (firstJoin),
// which then counts for inflightTTL. growth is an unbooked class's guessed growth past its first join,
// which only a fit for an expected size counts, for growthTTL.
type charge struct {
	at        time.Time
	packets   int
	firstJoin int
	growth    int
	heldAt    time.Time
}

// growthTTL is how long an unbooked class's guessed growth steers later placements: as long as a
// node would have held it (protocol.MaxReservationTTLSeconds), after which its joins show what it is.
const growthTTL = protocol.MaxReservationTTLSeconds * time.Second

type placementSelection struct {
	node     *Adapter
	load     nodeLoad
	free     int
	rank     int  // how far the node's region is from the caller for this class (see regionRank)
	near     int  // how far the node's region is from the caller (see regionRanks)
	short    bool // the selection fits only a first join, not the expected size
	window   bool // the selection is a demand window node
	regional bool // the selection is a demand window node that names its region
	full     bool
	guarded  bool
	answer   bool
	tooOld   bool
}

// selectPlacement finds the node for a class of expected Participants, by best fit, or by most room
// for an unbooked class (see Place), from the node named only when that is set. It picks the best
// standing node and the best window node apart, then the better of the two, so a window node never wins
// through another window node that beat a standing node on different terms. It holds f.mu.
func (f *Fleet) selectPlacement(expected int, unbooked bool, only string, rank func(*Adapter) int) placementSelection {
	var selection placementSelection
	var fits, fallbacks [2]placementSelection // standing nodes, then window nodes
	for index, node := range f.placementOrder {
		if only != "" && node.node != only {
			continue
		}
		load, free, growth, ok := f.candidate(node, &selection)
		if !ok {
			continue
		}
		window, near := index >= f.standingPlaced, rank(node)
		kind := placementKind(window)
		next := placementSelection{node: node, load: load, window: window, regional: window && node.region != "", near: near}
		if fit := free - growth; load.holds(expected) && fit >= load.reservation(expected) {
			next.free, next.rank = fit, load.regionRank(near, fit, expected, unbooked)
			if beats(unbooked, fits[kind], next) {
				fits[kind].pick(next)
			}
		}
		if next.free, next.rank = free, near; free >= load.episode && beats(unbooked, fallbacks[kind], next) {
			fallbacks[kind].pick(next)
		}
		selection.full = selection.full || free < load.episode
	}
	fallback := better(unbooked, fallbacks[0], fallbacks[1])
	if fit := better(unbooked, fits[0], fits[1]); fit.node != nil {
		selection.pick(fit)
	}
	if selection.node == nil && fallback.node != nil {
		selection.node, selection.load, selection.free, selection.short = fallback.node, fallback.load, fallback.free, true
	}
	return selection
}

// candidate reads a node's last probe, its room after this process's recent placements and the
// guessed growth of the unbooked classes among them, and notes on selection why a node that is not a
// candidate was left out. It holds f.mu.
func (f *Fleet) candidate(node *Adapter, selection *placementSelection) (load nodeLoad, free, growth int, ok bool) {
	switch f.verdicts[node.node] {
	case verdictTooOld:
		selection.tooOld = true
		return load, 0, 0, false
	case verdictUnknown:
		return load, 0, 0, false
	}
	load, probed := f.loads[node.node]
	if !probed || time.Since(load.at) > probeFreshness {
		return load, 0, 0, false
	}
	selection.answer = true
	switch {
	case load.Draining:
		return load, 0, 0, false
	case load.hostGuard:
		selection.guarded = true
		return load, 0, 0, false
	}
	charged, growth := f.charged(node.node, load)
	return load, load.room - charged, growth, true
}

func (selection placementSelection) overflow() mediaplane.Placement {
	none := mediaplane.Placement{Reason: mediaplane.PlacementOverflowNodeUnavailable}
	switch {
	case selection.full:
		none.Reason = mediaplane.PlacementOverflowNoRoom
	case selection.guarded:
		none.Reason = mediaplane.PlacementOverflowHostGuard
	case selection.answer:
		none.Reason = mediaplane.PlacementOverflowDraining
	case selection.tooOld:
		none.Reason = mediaplane.PlacementOverflowNodeProtocol
	}
	return none
}

// refusal is the placement a call gets when no node has room for its first join. It holds f.mu.
func (f *Fleet) refusal(selection placementSelection, now time.Time) mediaplane.Placement {
	refused := selection.overflow()
	switch refused.Reason {
	case mediaplane.PlacementOverflowNoRoom, mediaplane.PlacementOverflowHostGuard, mediaplane.PlacementOverflowDraining:
		if wait, ok := f.growth.waitFor(now); ok {
			return mediaplane.Placement{Reason: mediaplane.PlacementCapacityWait, Wait: wait}
		}
	}
	return refused
}

const (
	// windowBoot is about how long a window node takes from create to taking Episodes, at the 90th percentile.
	windowBoot = 60 * time.Second
	// A call waits at least shortestWait, so a node past its usual boot time is not asked for every second, and at
	// most longestWait, so a call learns soon after room appears. With no node booting yet the controller creates one
	// when the call's demand wakes it, and the call first asks again after firstWait.
	shortestWait = 5 * time.Second
	longestWait  = 30 * time.Second
	firstWait    = 15 * time.Second
)

// growthReading is the window controller's last word on adding room, and when this replica read it.
type growthReading struct {
	sfufleet.Growth
	at time.Time
}

// waitFor says whether a call that found no room should wait, and for how long: until the newest booting window node
// should take Episodes, within shortestWait and longestWait, or firstWait when none boots yet. A reading older than
// probeFreshness says nothing, since the directory has stopped answering.
func (g growthReading) waitFor(now time.Time) (time.Duration, bool) {
	if !g.CanGrow || now.Sub(g.at) > probeFreshness {
		return 0, false
	}
	if g.NewestStart.IsZero() {
		return firstWait, true
	}
	return min(longestWait, max(shortestWait, windowBoot-now.Sub(g.NewestStart))), true
}

// charged is what this process placed on a node in the last inflightTTL that the node's last probe
// may not show, and the guessed growth of the unbooked classes it placed there in the last
// growthTTL. It forgets older placements. A placement whose hold the node acknowledged stops
// counting once a probe read after the acknowledgement arrives. It holds f.mu.
func (f *Fleet) charged(node string, load nodeLoad) (packets, growth int) {
	live := slices.DeleteFunc(f.inflight[node], func(entry *charge) bool { return time.Since(entry.at) > max(inflightTTL, growthTTL) })
	f.inflight[node] = live
	for _, entry := range live {
		age := time.Since(entry.at)
		if age <= inflightTTL && (entry.heldAt.IsZero() || !load.at.After(entry.heldAt.Add(probeTimeout))) {
			packets += entry.packets
		}
		if age <= growthTTL {
			growth += entry.growth
		}
	}
	return packets, growth
}

// noRegionPreference ranks a node behind every region (see regionRanks), so that nodes ranked this
// way compare by room alone.
const noRegionPreference = 1 << 20

// spareRoom is the packets/s an unbooked class's node must keep free after the class's estimate for
// its region to count: room for the call to grow to about 15 people, four times its guess, on measured
// admission's charges. It is one number for every node, so a roomier node never ranks behind a smaller
// one with less room, and it does not shrink with the charge for the guess: at three times that charge,
// six calls from one country packed onto one node and were refused as they filled out.
const spareRoom = 21000

// reservation is what an Episode of that many Participants reserves on the node, from the node's
// own episodePackets table. A node that predates the table reports only its first join, which is
// then the only size placement can know.
func (load nodeLoad) reservation(participants int) int {
	if len(load.sizes) == 0 {
		return load.episode
	}
	return load.sizes[min(max(participants, 1), len(load.sizes))-1]
}

// maxParticipants is the most Participants the node's table sizes, which is the most one Episode
// may hold on it; zero when the node predates the table.
func (load nodeLoad) maxParticipants() int { return len(load.sizes) }

// holds reports whether the node admits an Episode of that many Participants at all. Its table
// ends at the largest one it admits, so a small node never counts as a full fit for a class whose
// mandatory media it would refuse. A node that predates the table can only be judged by its first join.
func (load nodeLoad) holds(participants int) bool {
	return len(load.sizes) == 0 || participants <= len(load.sizes)
}
