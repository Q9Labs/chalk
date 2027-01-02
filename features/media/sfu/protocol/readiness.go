package protocol

type ReadyResponse struct {
	// Protocol is WireProtocol. Absent on a node that predates the field.
	Protocol int `json:"protocol,omitempty"`
	// Revision is the source commit the node was built from, as set at deploy (SFU_VERSION).
	// It is "dev" on a local run.
	Revision        string `json:"revision,omitempty"`
	NodeIncarnation string `json:"nodeIncarnation"`
	// Sessions is the live sessions: one for each Participant and each recorder that joins over WebRTC.
	// A recording over the local capture tap opens none. HeldSessions is what the node's holds still
	// promise. A join that would take the two past MaxSessions is refused. A node that predates the
	// last two omits them.
	Sessions     int `json:"sessions"`
	HeldSessions int `json:"heldSessions,omitempty"`
	MaxSessions  int `json:"maxSessions,omitempty"`
	// PacketBudget is the node's packets/s budget and ReservedPackets what live Episodes are charged
	// against it: their mandatory media (every microphone hop, camera uplink, one screen share and
	// every capture), which the node never lowers. Camera downlinks are not charged; the node lowers
	// them to share the budget. A new Episode is placed only within PacketBudget. The Episodes already
	// there may grow past it, to half as much again, so ReservedPackets can exceed PacketBudget and such
	// a node has no room. A join is refused past that, or when ActualPackets, what the node forwarded
	// over the last second, plus its new charge would pass AdmitPackets. A node that predates measured admission omits AdmitPackets and
	// ActualPackets and charges every Episode its whole peak instead.
	PacketBudget    int `json:"packetBudget"`
	ReservedPackets int `json:"reservedPackets"`
	AdmitPackets    int `json:"admitPackets,omitempty"`
	ActualPackets   int `json:"actualPackets,omitempty"`
	// NewEpisodePackets is what a new Episode is charged at its first join. The API
	// places a new Episode only on a node with at least this much budget left.
	NewEpisodePackets int `json:"newEpisodePackets"`
	// EpisodePackets is what an Episode is charged at each size: entry i is the charge for i+1
	// Participants, up to the largest Episode the node admits (its per-Episode limit, or less on a
	// node whose ceiling cannot carry a bigger class's mandatory media). The API places a class
	// where its expected size fits, not only its first join. A node that predates the field omits it.
	EpisodePackets []int     `json:"episodePackets,omitempty"`
	Host           HostState `json:"host"`
	// SessionKinds lists the non-default session kinds this node creates, such as
	// "capture". A node that predates session kinds omits it.
	SessionKinds []string `json:"sessionKinds,omitempty"`
	// DrainIfMatch advertises the incarnation precondition on drain and undrain.
	DrainIfMatch bool `json:"drainIfMatch,omitempty"`
	// LogsExport says whether the node's diagnosis trail leaves it for the log store. A node that
	// predates the field omits it, so a caller reads absence as unknown, never as off.
	LogsExport *bool `json:"logsExport,omitempty"`
	DrainState
}

// Taken is the packets/s of the node's budget a new charge cannot use now: what live Episodes are
// charged, and at least what the measured line leaves no room for and the share of its sessions in
// use, so a caller that places by PacketBudget - Taken() places only where the node admits. A session
// is worth less of the budget than any class is charged for one, so the room left always has the
// sessions for the classes that fit it. A node that predates a limit is not judged by it.
func (r ReadyResponse) Taken() int {
	taken := r.ReservedPackets
	if r.AdmitPackets > 0 {
		taken = max(taken, r.PacketBudget-(r.AdmitPackets-r.ActualPackets))
	}
	if r.MaxSessions > 0 {
		taken = max(taken, r.PacketBudget*(r.Sessions+r.HeldSessions)/r.MaxSessions)
	}
	return taken
}

// DrainState is what a restart waits on. The drain and undrain requests answer with it and
// readiness carries it. A node restarts without interrupting a call once Allocations and
// CleanupDebt are both zero.
type DrainState struct {
	// Draining is true while the node refuses new Episodes. Calls already on it continue and
	// still take joins.
	Draining bool `json:"draining"`
	// Allocations counts what the node holds for live Episodes: its sessions, capture sessions
	// included, and Episodes that everybody left while the node's own worker records them. Source
	// leases are not in it.
	Allocations int `json:"allocations"`
	// CleanupDebt counts closes that have begun and not finished.
	CleanupDebt int `json:"cleanupDebt"`
	// SourceLeases counts the source leases open now. It is informational: leases are soft state,
	// the API renews standing grants with no session on the node, and a restart drops them, so
	// they do not hold a restart.
	SourceLeases int `json:"sourceLeases"`
}
