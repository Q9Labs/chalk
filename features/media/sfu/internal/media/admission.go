package media

import (
	"fmt"
	"math"
	"slices"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// Admission is measured. An Episode's supported peak is what it sends when each Participant
// publishes up to CamerasPerParticipant simulcast cameras and one microphone, and receives every
// other Participant's cameras at their top layer and microphone, and one screen share with its audio
// runs. A camera costs u packets/s on its uplink, because the publisher sends every layer, and d to
// each subscriber, one layer. With m cameras, audio a and a screen share of s per hop, n
// Participants need
//
//	n·(m·u + a) (uplinks) + n·(n-1)·(m·d + a) (downlinks) + n·(s + a) (the screen share's
//	uplink and its n-1 downlinks, audio included) packets/s.
//
// That peak, capped at the Episode's packet ceiling, is only what the Episode may use
// (episodeReservation). Real cameras send well below the top layer's cost and most viewers are not
// sent every camera at it, so a node that reserved the peak turned people away for node_full while
// it forwarded a fifth of its budget. The node charges an Episode only its mandatory media instead
// (episodeCharge): every microphone hop, every camera uplink and one screen share, which the plan
// can never lower. Camera downlinks are elastic: when the Episodes together would forward more than
// the budget, each tick shares what the mandatory media leaves among them (shareBudget), and the plan
// lowers and pauses cameras to fit. A join is refused when the charges would pass the budget, or when
// what the node forwards now plus the join's new charge would pass admitShare of it, so the node
// admits only into room it measurably has. An Episode needs room for two Participants from its first
// join, so a lone Participant is charged what two would be.
//
// A call of more than LargeCallParticipants shows its Participants as small tiles, which the SDK
// asks at the low layer, so a subscriber's camera downlinks are reserved at SmallTileStreamCost,
// except one featured Participant's cameras at the top-layer cost. Its ceiling is the node
// budget, because a call that large carries more audio than a class-sized ceiling leaves room for.
func (n *Node) episodeReservation(participants int) int {
	if participants <= 0 {
		return 0
	}
	reserved := min(n.nominalReservation(participants), n.episodeCeiling(participants))
	if n.largeCall(participants) {
		// A call that shrinks below the threshold must not reserve less than it did above it,
		// so a departure never grows the node's total past its budget.
		reserved = max(reserved, n.episodeReservation(n.cfg.LargeCallParticipants))
	}
	return reserved
}

// largeCall reports whether an Episode of that many Participants shows its cameras as small tiles.
func (n *Node) largeCall(participants int) bool {
	return n.cfg.LargeCallParticipants > 0 && participants > n.cfg.LargeCallParticipants
}

// nominalReservation is the peak above for at least two Participants, before the ceiling applies.
func (n *Node) nominalReservation(participants int) int {
	cfg, count := n.cfg, max(participants, 2)
	cameras := cfg.CamerasPerParticipant
	uplink := cameras*cfg.CameraUplinkCost + cfg.AudioStreamCost
	cameraDownlinks := (count - 1) * cameras * cfg.VideoStreamCost
	if n.largeCall(count) {
		cameraDownlinks = cameras*cfg.VideoStreamCost + (count-2)*cameras*cfg.SmallTileStreamCost
	}
	downlink := (count-1)*cfg.AudioStreamCost + cameraDownlinks
	screen := cfg.ScreenStreamCost + cfg.AudioStreamCost
	return count*uplink + count*downlink + count*screen
}

// episodeCeiling is the most packets/s an Episode of that many Participants may use: the configured
// ceiling, or the node's whole budget for a large call, and never more than the budget.
func (n *Node) episodeCeiling(participants int) int {
	if n.largeCall(participants) {
		return n.cfg.PacketBudget
	}
	return min(n.cfg.EpisodePacketCeiling, n.cfg.PacketBudget)
}

// mandatoryPackets is the media the allocator can never lower: every microphone to every
// Participant, n·n audio hops, each camera's uplink, because the plan lowers only what
// subscribers receive, and the screen share's video and audio to all n when one runs.
func (n *Node) mandatoryPackets(participants int, screen bool) int {
	cfg := n.cfg
	packets := cfg.AudioStreamCost*participants*participants + cfg.CameraUplinkCost*cfg.CamerasPerParticipant*participants
	if screen {
		packets += (cfg.ScreenStreamCost + cfg.AudioStreamCost) * participants
	}
	return packets
}

// admitShare is the most of the budget a join may take the node's measured packets to: what it
// forwards now plus the join's new charge. The rest absorbs traffic that rises between ticks, such as
// cameras coming back after a pause.
const admitShare = 0.9

// episodeCharge is what an Episode of that many Participants charges against the node budget: the
// mandatory media of at least two Participants with one screen share running, never more than its
// packet ceiling.
func (n *Node) episodeCharge(participants int) int {
	if participants <= 0 {
		return 0
	}
	return min(n.mandatoryPackets(max(participants, 2), true), n.episodeCeiling(participants))
}

// AdmitPackets is the most packets/s the node lets a join take what it forwards to (see admitShare).
func (n *Node) AdmitPackets() int { return int(admitShare * float64(n.cfg.PacketBudget)) }

// actualPackets is what the node forwarded over the last second, from the control loop's latest tick.
func (n *Node) actualPackets() int {
	if stats := n.stats.Load(); stats != nil {
		return int(math.Round(stats.packets))
	}
	return 0
}

// fits reports whether the node takes a change that brings its charges to total and adds growth to
// them: the charges stay within the budget, and growth, when there is any, still fits under
// AdmitPackets on top of what the node forwards now. A change that adds no charge, such as a join a
// hold already promised, needs only the first. The caller holds n.mu.
func (n *Node) fits(total, growth int) bool {
	return total <= n.cfg.PacketBudget && (growth <= 0 || n.actualPackets()+growth <= n.AdmitPackets())
}

type episodeKey struct{ tenant, episode string }

func episodeOf(scope protocol.Scope) episodeKey { return episodeKey{scope.TenantID, scope.EpisodeID} }

// NewEpisodePackets is the charge of an Episode's first join: room for two Participants.
func (n *Node) NewEpisodePackets() int { return n.episodeCharge(1) }

// EpisodePackets lists what an Episode is charged at each size: entry i is the charge for i+1
// Participants, up to the largest Episode the node admits. It is the same table admission charges, so
// the API sizes a placement with the node's own numbers.
func (n *Node) EpisodePackets() []int {
	sizes := make([]int, 0, max(n.cfg.MaxEpisodeParticipants, 0))
	for participants := 1; participants <= n.cfg.MaxEpisodeParticipants; participants++ {
		// The table ends at the largest Episode the node admits: past it, mandatory media alone
		// outgrows the Episode's ceiling and admit refuses the join whatever the node has free, or
		// its charge passes the measured line, so even an idle node cannot hold it.
		if n.mandatoryPackets(participants, false) > n.episodeCeiling(participants) || n.episodeCharge(participants) > n.AdmitPackets() {
			break
		}
		sizes = append(sizes, n.episodeCharge(participants))
	}
	return sizes
}

// reservations sums the Episodes' charges, leaving out one session that is about to be
// replaced. An Episode is charged for the larger of
// its live sessions and the Participants its hold promised (see ReserveEpisode), so a join into a
// held Episode replaces the hold and never counts twice. A hold's capture packets add to the total
// until a capture session takes them. A capture session adds what its accepted subscriptions
// reserve (see reserveCapture) to the total and no Participant to its Episode, so a recording
// takes node budget without changing what the Episode's callers reserve. Expired holds are
// released first. The caller holds n.mu.
func (n *Node) reservations(leaving *Session) int {
	n.expireHolds()
	total := 0
	for _, rec := range n.episodes {
		held := 0
		if rec.hold != nil {
			held = rec.hold.participants
			total += rec.hold.capture
		}
		total += rec.captureReserved(leaving) + n.episodeCharge(max(rec.count(true, leaving, 0), held))
	}
	return total
}

// reservedPackets is the sum of every live Episode's charge. The caller holds n.mu.
func (n *Node) reservedPackets() int {
	return n.reservations(nil)
}

// admit checks that one more Participant fits in its Episode and on the node. replacing is the
// older generation of the same Participant that the new session replaces, if any, so a
// reconnect does not count twice. The caller holds n.mu.
func (n *Node) admit(scope protocol.Scope, replacing *Session) error {
	total := n.reservations(replacing)
	key := episodeOf(scope)
	count := n.episodes[key].count(true, replacing, 0)
	if count+1 > n.cfg.MaxEpisodeParticipants {
		return n.refuseFor(scope, RefusedEpisodeFull, errEpisodeFull)
	}
	// A replacement keeps its Participant's place, so only a new Episode meets the guard.
	// A held Episode passed the guard when it was reserved.
	if count == 0 && replacing == nil && n.heldParticipants(key) == 0 {
		if reason := n.guard.closedReason(); reason != "" {
			return n.refuseFor(scope, reason, fmt.Errorf("%w: %s", errAdmissionClosed, reason))
		}
	}
	if n.mandatoryPackets(count+1, n.screenOf(key) != nil) > n.episodeCeiling(count+1) {
		return n.refuseFor(scope, RefusedMandatoryMedia, errMandatoryMedia)
	}
	held := n.heldParticipants(key)
	growth := n.episodeCharge(max(count+1, held)) - n.episodeCharge(max(count, held))
	// A replacement takes back its own Participant's seat, so it brings the node no new traffic and
	// meets only the budget.
	measured := growth
	if replacing != nil {
		measured = 0
	}
	if !n.fits(total+growth, measured) {
		return n.refuseFor(scope, RefusedNodeFull, errNodeFull)
	}
	return nil
}

// admitCapture checks that one more capture session fits its Episode. It reserves no packets: the
// capture reserves each track it pulls (see reserveCapture). replacing is the
// older epoch of the same capture, which the new session replaces, so a new epoch does not count
// twice. A capture joins an Episode the node already hosts; it never opens one, so the host guard
// that closes admission to new Episodes does not apply. The caller holds n.mu.
func (n *Node) admitCapture(scope protocol.Scope, replacing *Session) error {
	if n.cfg.MaxCapturesPerEpisode == 0 {
		return fmt.Errorf("%w: this node takes no capture sessions", ErrUnsupportedOperation)
	}
	key := episodeOf(scope)
	if !n.hostsEpisode(key) {
		return fmt.Errorf("%w: the node hosts no Participant of this Episode", ErrSessionGone)
	}
	captures := n.episodes[key].count(false, replacing, 0)
	if captures+1 > n.cfg.MaxCapturesPerEpisode {
		return n.refuseFor(scope, RefusedCaptureLimit, errCaptureLimit)
	}
	return nil
}

// captureCost is the packets/s a capture reserves for one subscription: the Participant cost of
// the same track at its top layer, because a capture is never lowered and keeps the layer it asks for.
func (n *Node) captureCost(pub *publication) int {
	switch {
	case !pub.video():
		return n.cfg.AudioStreamCost
	case pub.source == sourceScreen:
		return n.cfg.ScreenStreamCost
	}
	return n.cfg.VideoStreamCost
}

// captureLease is what one capture subscription reserved: its cost, and the part of it that it
// took from its Episode's hold (hold and borrowed). Each subscription owns its lease, so ending
// one gives back only what it borrowed. n.mu guards borrowed.
type captureLease struct {
	cost     int
	hold     *episodeHold
	borrowed int
}

// reserveCapture adds one subscription's cost to the capture's reservation, or refuses it when the
// node budget has no room. A capture creates no Participant, so it reserves per accepted
// subscription instead of up front. releaseCapture returns the cost when the subscription ends.
func (n *Node) reserveCapture(s *Session, cost int) (*captureLease, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	total := n.reservations(nil)
	// The Episode's hold already counts the packets it kept for captures, so a capture takes them
	// from the hold instead of adding to the total.
	hold := n.holdOf(episodeOf(s.scope))
	held := 0
	if hold != nil {
		held = min(cost, hold.capture)
	}
	// A capture's tracks are mandatory and its recording already admitted, so it meets only the
	// budget, never the measured line: the plan lowers viewers' cameras to make room for it.
	if total-held+cost > n.cfg.PacketBudget {
		return nil, n.refuseFor(s.scope, RefusedNodeFull, errNodeFull)
	}
	lease := &captureLease{cost: cost}
	if hold != nil {
		lease.hold, lease.borrowed = hold, held
		hold.capture -= held
		hold.lent += held
	}
	s.captureReserved += cost
	s.captureLeases = append(s.captureLeases, lease)
	return lease, nil
}

func (n *Node) releaseCapture(s *Session, lease *captureLease) {
	n.mu.Lock()
	defer n.mu.Unlock()
	s.captureReserved -= lease.cost
	s.captureLeases = slices.DeleteFunc(s.captureLeases, func(held *captureLease) bool { return held == lease })
	// Packets the subscription took from its Episode's hold go back to it while that same hold
	// lasts, so a failed or replaced subscription does not hand promised room to other Episodes.
	// Only this subscription's own borrow goes back, never another subscription's.
	key := episodeOf(s.scope)
	if hold := n.holdOf(key); hold != nil && hold == lease.hold {
		hold.capture += lease.borrowed
		hold.lent -= lease.borrowed
		lease.borrowed = 0
	}
	n.dropSpentHold(key)
}

// adoptCaptureLeases moves the Episode's live capture subscriptions onto its new hold. The hold
// keeps only the capture bound they do not already reserve, so they borrow the rest of it as
// their lent share, and ending one returns its share to the new hold. Without this, a
// subscription that ends after a re-reserve would give the room back to nobody and the Episode
// would end up promised less than its bound. The caller holds n.mu.
func (n *Node) adoptCaptureLeases(key episodeKey, hold *episodeHold, bound int) {
	room := bound
	for _, session := range n.episodes[key].list() {
		if session.kind.participant {
			continue
		}
		for _, lease := range session.captureLeases {
			lease.hold, lease.borrowed = hold, min(lease.cost, room)
			room -= lease.borrowed
			hold.lent += lease.borrowed
		}
	}
}

// capturePackets is what the Episode's live capture sessions reserve for their subscriptions.
// The caller holds n.mu.
func (n *Node) capturePackets(key episodeKey) int { return n.episodes[key].captureReserved(nil) }
