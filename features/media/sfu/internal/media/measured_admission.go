package media

import "math"

// admitShare is the most of the budget a join may take the node's measured packets to: what it
// forwards now plus the join's new charge. The rest absorbs traffic that rises between ticks, such as
// cameras coming back after a pause.
const admitShare = 0.9

// growthShare is how far past the budget the charges may go as classes the node already carries grow.
// A charge is the most mandatory media a class could send, and real classes send a fraction of it, so
// a node can be charged its whole budget while it forwards a sixth of it. A running class never moves,
// so past the budget its next person or recorder is judged by the measured line. The multiple bounds
// what the charged classes can send if they all switch everything on at once. A 2 vCPU node then
// pauses every camera and keeps audio and screens going (docs/plans/sfu-capacity-calibration.md).
const growthShare = 1.5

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

// fits reports whether a class placed on the node may take a change that brings the node's charges to
// total and adds growth to them: the charges stay within growthShare of the budget, and growth, when
// there is any, still fits under AdmitPackets on top of what the node forwards now. A change that adds
// no charge, such as a join a hold already promised, needs only the first. The budget itself bounds
// placement: the API places a class only where PacketBudget has room, and a hold is refused past it
// unless it recovers a class the fleet already carried (see holdFits). The caller holds n.mu.
func (n *Node) fits(total, growth int) bool {
	return float64(total) <= growthShare*float64(n.cfg.PacketBudget) && (growth <= 0 || n.actualPackets()+growth <= n.AdmitPackets())
}

// price adds to the Episode's base what its microphones and screen share send each subscriber, and
// prices each camera at every plan level from what each subscriber is allowed.
func (n *Node) price(episode *episodeTick, now int64) {
	for _, subscription := range episode.subscriptions {
		pub := subscription.pub
		limit := subscription.alloc.limit()
		if !pub.video() || pub.source == sourceScreen {
			if !pub.video() {
				limit = serverLimit{}
			}
			episode.base += subscription.packetRate(limit, now)
			continue
		}
		camera := episode.cameras[pub]
		if camera == nil {
			camera = &plannedCamera{voiced: pub.session.lastVoiced.Load(), order: pub.order, level: pub.plan}
			episode.cameras[pub] = camera
		}
		for level := range planLevels {
			camera.cost[level] += subscription.packetRate(limit.capped(level), now)
		}
	}
	episode.ceiling = float64(n.episodeReservation(len(episode.sessions)))
}

// priceAndShare prices every Episode's media and then sets each one's ceiling for this tick.
func (n *Node) priceAndShare(episodes map[episodeKey]*episodeTick, captured float64, now int64) {
	for _, episode := range episodes {
		n.price(episode, now)
	}
	n.shareBudget(episodes, captured)
}

// shareBudget holds the node under its packet budget. Admission charges an Episode only the media
// the plan can never lower, so the Episodes' camera downlinks together may want more than the budget
// has left. Each Episode's elastic demand is what its cameras would send at the levels the
// subscribers' links allow, within its own ceiling; when the sum outgrows what the budget leaves
// after every Episode's base and the captures, each Episode gets that room in proportion to its
// demand, so every class lowers its cameras by the same share and no class pauses for another's
// growth. With room for every demand the ceilings stay as they are.
func (n *Node) shareBudget(episodes map[episodeKey]*episodeTick, captured float64) {
	room := float64(n.cfg.PacketBudget) - captured
	elastic := make(map[*episodeTick]float64, len(episodes))
	demand := 0.0
	for _, episode := range episodes {
		open := episode.base
		for _, camera := range episode.cameras {
			open += camera.cost[planOpen]
		}
		elastic[episode] = max(0, min(open, episode.ceiling)-episode.base)
		demand += elastic[episode]
		room -= episode.base
	}
	if demand <= room || demand == 0 {
		return
	}
	share := max(0, room) / demand
	for _, episode := range episodes {
		episode.ceiling = min(episode.ceiling, episode.base+elastic[episode]*share)
	}
}
