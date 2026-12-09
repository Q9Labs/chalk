package chalksfu

import (
	"slices"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// Place picks the node for a new Episode by best fit: of the nodes with room for the class at its
// expected size, the one with the least room left, so classes pack onto busy nodes and a large
// class still finds a node with room for it. Room is the node's packet budget less what it reserves
// at its last probe and less what this process placed there since (see charged). A class is sized
// at request.ExpectedSize() Participants with the node's own episodePackets table. Ties go to the
// earlier node in placement order: standing nodes in configuration order, then accepting window
// nodes, so window nodes empty first.
//
// Only a node whose last answer showed a wire protocol of at least minNodeProtocol, that answered
// within probeFreshness, is not draining and whose host guard is open is a candidate.
//
// When no candidate has room for the expected size, the class starts on the best fit for its first
// join, as before sizing existed, and the placement is short: the caller logs it and the window
// controller sizes its fleet from the live class's expected size. When no candidate has room even
// for a first join, room is false, no node is named, and the caller refuses the Episode. The reason
// says why: a node that takes new Episodes was full, else a node's host guard refused them (spare
// budget or not), else every answering node was draining, else overflow_node_protocol_too_old when
// some node is known to be old, else overflow_node_unavailable.
//
// A booked class is charged its full reservation at once, so concurrent creations spread before
// any probe shows them, and an Episode with an ID gets a node hold of that size (see holdPlacement),
// which every API replica then reads in the node's reservedPackets. An unbooked class's size is a
// guess, so it picks its node by that guess but is charged and held as its first join only. A hold
// is room the node refuses everyone else, so three guessed holds on a 36,000 node would turn away a
// fourth Episode's first join. Its growth is the window controller's to plan for. A short placement is charged only its first join and gets no hold either, since the
// node cannot hold more.
//
// It reads the last probes and does no I/O of its own, because Episode creation calls it inside a
// database transaction; the hold is sent in the background.
func (f *Fleet) Place(request mediaplane.PlacementRequest) (placement mediaplane.Placement, room bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	expected := request.ExpectedSize()
	selection := f.selectPlacement(expected)
	if selection.node == nil {
		return selection.overflow(), false
	}
	placement = mediaplane.Placement{Node: selection.node.node, Incarnation: selection.load.incarnation, Reason: mediaplane.PlacementPrimary, Expected: expected}
	placement.Short = selection.short
	entry := &charge{at: time.Now(), packets: selection.load.episode, firstJoin: selection.load.episode}
	f.inflight[placement.Node] = append(f.inflight[placement.Node], entry)
	if request.Expected > 0 && !selection.short {
		entry.packets = selection.load.reservation(expected)
		if request.EpisodeID != "" && selection.load.maxParticipants() > 0 {
			go f.holdPlacement(selection.node, request, expected, entry)
		}
	}
	return placement, true
}

// charge is what this process placed on a node and the node may not show yet. heldAt is when the
// node acknowledged the placement's hold; a probe read after that shows the hold, so the charge
// stops counting there. A node that refuses the hold holds only the first join (firstJoin).
type charge struct {
	at        time.Time
	packets   int
	firstJoin int
	heldAt    time.Time
}

type placementSelection struct {
	node    *Adapter
	load    nodeLoad
	free    int
	short   bool // the selection fits only a first join, not the expected size
	full    bool
	guarded bool
	answer  bool
	tooOld  bool
}

func (f *Fleet) selectPlacement(expected int) placementSelection {
	var selection, fallback placementSelection
	for _, node := range f.placementOrder {
		load, free, ok := f.candidate(node, &selection)
		if !ok {
			continue
		}
		if need := load.reservation(expected); load.holds(expected) && free >= need && (selection.node == nil || free < selection.free) {
			selection.node, selection.load, selection.free = node, load, free
		}
		if free >= load.episode && (fallback.node == nil || free < fallback.free) {
			fallback.node, fallback.load, fallback.free = node, load, free
		}
		if free < load.episode {
			selection.full = true
		}
	}
	if selection.node == nil && fallback.node != nil {
		selection.node, selection.load, selection.free, selection.short = fallback.node, fallback.load, fallback.free, true
	}
	return selection
}

// candidate reads a node's last probe and its room after this process's recent placements, and
// notes on selection why a node that is not a candidate was left out. It holds f.mu.
func (f *Fleet) candidate(node *Adapter, selection *placementSelection) (nodeLoad, int, bool) {
	switch f.verdicts[node.node] {
	case verdictTooOld:
		selection.tooOld = true
		return nodeLoad{}, 0, false
	case verdictUnknown:
		return nodeLoad{}, 0, false
	}
	load, probed := f.loads[node.node]
	if !probed || time.Since(load.at) > probeFreshness {
		return nodeLoad{}, 0, false
	}
	selection.answer = true
	switch {
	case load.Draining:
		return nodeLoad{}, 0, false
	case load.hostGuard:
		selection.guarded = true
		return nodeLoad{}, 0, false
	}
	return load, load.room - f.charged(node.node, load), true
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

// charged is what this process placed on a node in the last inflightTTL that the node's last probe
// may not show, and forgets older placements. A placement whose hold the node acknowledged stops
// counting once a probe read after the acknowledgement arrives. It holds f.mu.
func (f *Fleet) charged(node string, load nodeLoad) int {
	live := slices.DeleteFunc(f.inflight[node], func(entry *charge) bool { return time.Since(entry.at) > inflightTTL })
	f.inflight[node] = live
	total := 0
	for _, entry := range live {
		if entry.heldAt.IsZero() || !load.at.After(entry.heldAt.Add(probeTimeout)) {
			total += entry.packets
		}
	}
	return total
}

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
