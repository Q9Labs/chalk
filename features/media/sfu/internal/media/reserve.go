package media

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"time"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// maxHolds bounds the Episodes a node holds ahead of their joins. The packet budget already
// limits them, so this only bounds a node whose budget dwarfs its Episodes.
const maxHolds = 64

// defaultReserveLimit bounds the reserve results kept for replay.
const defaultReserveLimit = 1 << 10

// episodeHold is an Episode reserved before any Participant rejoins, from the shape the API admitted on
// the node it recovers from. Its Participants count as reserved until their sessions join, which
// replace the hold, and its capture sessions and packets until captures take them. What is left
// is released when the hold expires or the Episode ends. generation also fences joins: a
// Participant create below it is stale. allocation is the binding generation the reserve
// committed, and only sessions of that allocation or a later one settle the hold: a session of the
// allocation being retired is about to close and must not spend the room reserved for the rejoin.
// n.mu guards it.
type episodeHold struct {
	generation   int64
	allocation   int64
	participants int // Participants not yet joined; the Episode reserves for at least this many
	captures     int // capture sessions not yet joined, which keep session slots
	capture      int // packets/s reserved for capture subscriptions not yet accepted
	lent         int // packets/s of capture that live subscriptions took from the hold
	expires      time.Time
}

type reserveRecord struct {
	digest   [sha256.Size]byte
	response protocol.ReserveEpisodeResponse
}

// heldParticipants is what the Episode's hold promises. The caller holds n.mu.
func (n *Node) heldParticipants(key episodeKey) int {
	if held := n.holdOf(key); held != nil {
		return held.participants
	}
	return 0
}

// expireHolds releases every hold past its deadline. It is idempotent, and every read of the
// node's reservations runs it first, so an expired hold never counts. The caller holds n.mu.
func (n *Node) expireHolds() {
	now := n.now()
	for key, rec := range n.episodes {
		if rec.hold != nil && !now.Before(rec.hold.expires) {
			n.clearHold(key)
		}
	}
}

// settleHold lets the Episode's joined sessions replace what the hold promised for them.
// replacing is the session a join just fenced, which no longer counts. The caller holds n.mu.
func (n *Node) settleHold(key episodeKey, replacing *Session) {
	held := n.holdOf(key)
	if held == nil {
		return
	}
	rec := n.episodes[key]
	if rec.count(true, replacing, held.allocation) >= held.participants {
		held.participants = 0
	}
	if rec.count(false, replacing, held.allocation) >= held.captures {
		held.captures = 0
	}
	n.dropSpentHold(key)
}

// dropSpentHold deletes the Episode's hold once nothing is left in it and no live capture
// subscription owes it packets back. The caller holds n.mu.
func (n *Node) dropSpentHold(key episodeKey) {
	if held := n.holdOf(key); held != nil && held.participants == 0 && held.captures == 0 && held.capture == 0 && held.lent == 0 {
		n.clearHold(key)
	}
}

// promisedSlots is the sessions the holds other than skip still promise, beyond the live ones.
func (n *Node) promisedSlots(skip episodeKey) int {
	slots := 0
	for key, rec := range n.episodes {
		if key != skip && rec.hold != nil {
			slots += max(0, rec.hold.participants-rec.count(true, nil, 0)) + max(0, rec.hold.captures-rec.count(false, nil, 0))
		}
	}
	return slots
}

// sessionSlots is the session count the node's limit would see after one more session of the kind
// joins: the live sessions, less the one it replaces, and every Participant and capture a hold
// still promises. The caller holds n.mu.
func (n *Node) sessionSlots(scope protocol.Scope, kind *SessionKind, replacing *Session) int {
	n.expireHolds()
	key := episodeOf(scope)
	rec := n.episodes[key]
	participants, captures := rec.count(true, replacing, 0), rec.count(false, replacing, 0)
	if kind.participant {
		participants++
	} else {
		captures++
	}
	slots := 1 + len(n.sessions)
	if replacing != nil {
		slots--
	}
	if own := n.holdOf(key); own != nil {
		slots += max(0, own.participants-participants) + max(0, own.captures-captures)
	}
	return slots + n.promisedSlots(key)
}

// captureBound is the most packets/s the shape's capture sessions reserve when each pulls every
// microphone, every camera at its top layer and the screen share. A capture session reserves per
// accepted subscription at these costs (see captureCost).
func (n *Node) captureBound(shape protocol.EpisodeShape) int {
	cfg := n.cfg
	bound := shape.Participants * (shape.CamerasPerParticipant*cfg.VideoStreamCost + cfg.AudioStreamCost)
	if shape.ScreenShare {
		bound += cfg.ScreenStreamCost + cfg.AudioStreamCost
	}
	return shape.CaptureSlots * bound
}

// ReserveEpisode reserves a complete recovering Episode in one step, so its Participants rejoin
// into room that is already theirs instead of racing for it one retry at a time. It makes the
// same admission checks as a join, for the whole shape, under the node's lock: the Episode limit,
// the host guard for an Episode the node does not host, the Episode's mandatory media, the
// session limit and the packet budget. The same operation ID with the same body returns the first
// answer; a different body is a conflict. A newer reserve of the Episode replaces its hold, and an
// older generation is refused. A reserve of the same generation keeps at least the Participants the hold still promises.
func (n *Node) ReserveEpisode(request protocol.ReserveEpisodeRequest) (protocol.ReserveEpisodeResponse, error) {
	ttl, err := n.validateReserve(request)
	if err != nil {
		return protocol.ReserveEpisodeResponse{}, err
	}
	key, shape := episodeKey{request.TenantID, request.EpisodeID}, request.Shape
	digest := reserveDigest(request)

	n.mu.Lock()
	defer n.mu.Unlock()
	if n.stopped || n.draining {
		return protocol.ReserveEpisodeResponse{}, n.refuseEpisode(key, RefusedDraining, ErrDraining)
	}
	if err := n.refuseRetired(key, request.AllocationGeneration); err != nil {
		return protocol.ReserveEpisodeResponse{}, err
	}
	if err := n.refuseUnrecorded(key, request.AllocationGeneration); err != nil {
		return protocol.ReserveEpisodeResponse{}, err
	}
	// reservations drops expired holds first, so everything read below is live.
	total := n.reservations(nil)
	if record, ok := n.reserves.Get(request.OperationID); ok {
		if record.digest != digest {
			return protocol.ReserveEpisodeResponse{}, ErrOperationConflict
		}
		return record.response, nil
	}
	existing := n.holdOf(key)
	if existing != nil && request.Generation < existing.generation || n.newerSession(key, request.Generation) {
		return protocol.ReserveEpisodeResponse{}, ErrStaleGeneration
	}
	// A reserve of the same generation never shrinks the hold it replaces: two replicas that read
	// different Participant counts both reserve it, and the one that commits the Episode's move
	// may not be the one that reserves last.
	if existing != nil && request.Generation == existing.generation {
		shape.Participants = max(shape.Participants, existing.participants)
	}
	if existing == nil && n.heldEpisodes() >= maxHolds {
		return protocol.ReserveEpisodeResponse{}, n.refuseEpisode(key, RefusedHolds, fmt.Errorf("%w: the node holds the most reserved Episodes", ErrCapacityExceeded))
	}
	rec := n.episodes[key]
	live := rec.count(true, nil, 0)
	if shape.Participants > n.cfg.MaxEpisodeParticipants {
		return protocol.ReserveEpisodeResponse{}, n.refuseEpisode(key, RefusedEpisodeFull, errEpisodeFull)
	}
	if shape.CamerasPerParticipant > n.cfg.CamerasPerParticipant {
		return protocol.ReserveEpisodeResponse{}, n.refuseEpisode(key, RefusedCameras, fmt.Errorf("%w: the node reserves at most %d cameras per Participant", ErrCapacityExceeded, n.cfg.CamerasPerParticipant))
	}
	if shape.CaptureSlots > n.cfg.MaxCapturesPerEpisode {
		return protocol.ReserveEpisodeResponse{}, n.refuseEpisode(key, RefusedCaptureLimit, errCaptureLimit)
	}
	// An Episode the node already hosts or holds is not new, as in admit.
	if live == 0 && existing == nil {
		if reason := n.guard.closedReason(); reason != "" {
			return protocol.ReserveEpisodeResponse{}, n.refuseEpisode(key, reason, fmt.Errorf("%w: %s", errAdmissionClosed, reason))
		}
	}
	participants := max(live, shape.Participants)
	// Each rejoin meets the mandatory-media rule at its own count, and the ceiling changes with the
	// count, so the shape must pass at every count it reaches, not only at its last.
	screen := shape.ScreenShare || n.screenOf(key) != nil
	for count := live + 1; count <= participants; count++ {
		if n.mandatoryPackets(count, screen) > n.episodeCeiling(count) {
			return protocol.ReserveEpisodeResponse{}, n.refuseEpisode(key, RefusedMandatoryMedia, errMandatoryMedia)
		}
	}
	slots := len(n.sessions) + max(0, shape.Participants-live) + max(0, shape.CaptureSlots-rec.count(false, nil, 0)) + n.promisedSlots(key)
	if slots > n.cfg.MaxSessions {
		return protocol.ReserveEpisodeResponse{}, n.refuseEpisode(key, RefusedSessions, ErrCapacityExceeded)
	}
	// The hold is priced from the shape the floor above may have raised, capture bandwidth included.
	request.Shape = shape
	reserved, captureHold, fits := n.holdFits(key, request, total, max(live, n.heldParticipants(key)), participants, existing)
	if !fits {
		return protocol.ReserveEpisodeResponse{}, n.refuseEpisode(key, RefusedNodeFull, errNodeFull)
	}
	if request.AllocationGeneration != nil {
		if _, recorded := n.raiseRetirement(key, *request.AllocationGeneration); !recorded {
			return protocol.ReserveEpisodeResponse{}, n.refuseEpisode(key, RefusedRetirements, errRetirementsFull)
		}
	}
	expires := n.now().Add(ttl)
	hold := &episodeHold{generation: request.Generation, allocation: allocationOrZero(request.AllocationGeneration), participants: shape.Participants, captures: shape.CaptureSlots, capture: captureHold, expires: expires}
	n.setHold(key, hold)
	n.adoptCaptureLeases(key, hold, n.captureBound(shape))
	n.settleHold(key, nil)
	response := protocol.ReserveEpisodeResponse{NodeIncarnation: n.incarnation, ReservedPackets: reserved, ExpiresAt: expires}
	n.reserves.Remember(request.OperationID, reserveRecord{digest: digest, response: response})
	return response, nil
}

// holdFits prices a hold of that many Participants and reports whether the node takes it in place of
// the Episode's current reservation, its old hold included. Live capture subscriptions already reserve
// part of the shape's capture bound, so the new hold keeps only the rest (captureHold) and the Episode
// is not counted twice for them. The caller holds n.mu.
func (n *Node) holdFits(key episodeKey, request protocol.ReserveEpisodeRequest, total, counted, participants int, existing *episodeHold) (reserved, captureHold int, fits bool) {
	liveCapture := n.capturePackets(key)
	current := n.episodeCharge(counted) + liveCapture
	if existing != nil {
		current += existing.capture
	}
	captureHold = max(0, n.captureBound(request.Shape)-liveCapture)
	reserved = n.episodeCharge(participants) + liveCapture + captureHold
	total += reserved - current
	if request.PacketCeiling > 0 && total > request.PacketCeiling {
		return reserved, captureHold, false
	}
	// A recovery (AllocationGeneration set) restores a class the fleet already carried, which may have
	// grown past the budget and the measured line one join at a time, so it meets only growthShare: a
	// node that restarts takes back every class it carried.
	if request.AllocationGeneration != nil {
		return reserved, captureHold, n.fits(total, 0)
	}
	// Any other hold is room the node promises before anyone joins, so it stays within the budget and
	// its growth meets the measured line as a join's does.
	return reserved, captureHold, total <= n.cfg.PacketBudget && n.fits(total, reserved-current)
}

// newerSession reports whether a live Participant of the Episode holds a newer generation than the
// reserve carries, which makes the reserve stale. The caller holds n.mu.
func (n *Node) newerSession(key episodeKey, generation int64) bool {
	for _, session := range n.episodes[key].list() {
		if session.kind.participant && session.scope.Generation > generation {
			return true
		}
	}
	return false
}

// validateReserve checks the request's shape and returns its hold time.
func (n *Node) validateReserve(request protocol.ReserveEpisodeRequest) (time.Duration, error) {
	if err := checkIdentifier("operationId", request.OperationID); err != nil {
		return 0, err
	}
	if err := ValidateScope(protocol.Scope{TenantID: request.TenantID, EpisodeID: request.EpisodeID, ParticipantID: "episode", Generation: request.Generation}); err != nil {
		return 0, err
	}
	if request.AllocationGeneration != nil && *request.AllocationGeneration < 1 {
		return 0, Invalid("reserve_invalid", "allocationGeneration must be at least 1")
	}
	shape := request.Shape
	if shape.Participants < 1 || shape.CamerasPerParticipant < 0 || shape.CaptureSlots < 0 || request.PacketCeiling < 0 {
		return 0, Invalid("reserve_invalid", "shape needs at least one Participant and no negative counts or packetCeiling")
	}
	seconds := request.TTLSeconds
	if seconds == 0 {
		seconds = protocol.DefaultReservationTTLSeconds
	}
	if seconds < 1 || seconds > protocol.MaxReservationTTLSeconds {
		return 0, Invalid("reserve_invalid", "ttlSeconds must be between 1 and %d", protocol.MaxReservationTTLSeconds)
	}
	return time.Duration(seconds) * time.Second, nil
}

// reserveDigest identifies a reserve's body apart from its operation ID.
func reserveDigest(request protocol.ReserveEpisodeRequest) [sha256.Size]byte {
	request.OperationID = ""
	encoded, _ := json.Marshal(request)
	return sha256.Sum256(encoded)
}
