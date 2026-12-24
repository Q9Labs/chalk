package media

import (
	"fmt"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// productionNode is a node with production's cost model (config.Load's defaults) on the 2 vCPU
// budget, and no control loop: a test sets what it forwards with forward.
func productionNode(t *testing.T) *Node {
	t.Helper()
	cfg := config.Config{
		PacketBudget: 36000, VideoStreamCost: 300, CameraUplinkCost: 390, CamerasPerParticipant: 1, AudioStreamCost: 50,
		MaxSessions: 64, MaxEpisodeParticipants: 16, EpisodePacketCeiling: 11520, LargeCallParticipants: 6, SmallTileStreamCost: 90, ScreenStreamCost: 210,
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	return &Node{
		cfg: cfg, log: log, guard: newGuard(cfg.Guard, log), episodes: map[episodeKey]*episodeRecord{}, refusals: map[string]uint64{}, now: time.Now,
		sessions: map[string]*Session{}, reserves: newOrderedTable[string, reserveRecord](defaultReserveLimit), retired: newOrderedTable[episodeKey, retirement](retiredLimit),
	}
}

func (n *Node) forward(packets float64) { n.stats.Store(&mediaStats{packets: packets}) }

func (n *Node) holdClass(id string, participants int) {
	n.setHold(episodeKey{"tenant", id}, &episodeHold{participants: participants, expires: time.Now().Add(time.Minute)})
}

func (n *Node) admitFirstJoin(id string) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.admit(protocol.Scope{TenantID: "tenant", EpisodeID: id, ParticipantID: "p", Generation: 1}, nil)
}

// An Episode is charged only what the plan can never lower: every microphone hop, every camera
// uplink and one screen share. A three-person class is charged 2,400 packets/s where its whole peak
// reserved 4,200, and a six-person class 5,700 where it reserved 11,520.
func TestAnEpisodeIsChargedItsMandatoryMediaNotItsPeak(t *testing.T) {
	n := productionNode(t)
	for participants, want := range map[int]int{1: 1500, 2: 1500, 3: 2400, 6: 5700} {
		if got := n.episodeCharge(participants); got != want {
			t.Errorf("an Episode of %d is charged %d, want %d", participants, got, want)
		}
		if peak := n.episodeReservation(participants); n.episodeCharge(participants) > peak {
			t.Errorf("an Episode of %d is charged %d, more than its peak %d", participants, n.episodeCharge(participants), peak)
		}
	}
	if table := n.EpisodePackets(); table[0] != n.NewEpisodePackets() || table[2] != 2400 {
		t.Fatalf("episodePackets %v, want the charges", table)
	}
}

// The 10 December evening peak: the node reserved its whole budget for peaks its classes never
// sent and refused people at about 7,000 packets/s forwarded. Charged by mandatory media the same
// classes leave room, so a new class is admitted while the node forwards little.
func TestANodeForwardingLittleAdmitsWhatItsPeakReservationRefused(t *testing.T) {
	n := productionNode(t)
	for i, size := range []int{6, 5, 4, 4, 3, 3} {
		n.holdClass(fmt.Sprint("class-", i), size)
	}
	if peak := n.episodeReservation(6) + n.episodeReservation(5) + 2*n.episodeReservation(4) + 2*n.episodeReservation(3); peak+n.episodeReservation(1) <= 36000 {
		t.Fatalf("the classes reserve %d at their peaks; the scenario no longer fills the node", peak)
	}
	n.forward(7000)
	if err := n.admitFirstJoin("new-class"); err != nil {
		t.Fatalf("a new class on a node forwarding 7,000 packets/s was refused: %v", err)
	}
}

// A join is refused when what the node forwards plus the join's new charge would pass AdmitPackets,
// even with room under the budget for its charge.
func TestAJoinIsRefusedPastTheMeasuredLine(t *testing.T) {
	n := productionNode(t)
	n.holdClass("busy", 3)
	n.forward(float64(n.AdmitPackets() - n.NewEpisodePackets() + 1))
	if err := n.admitFirstJoin("new-class"); err == nil || n.refusals[RefusedNodeFull] != 1 {
		t.Fatalf("a join past the measured line was admitted (err %v, refusals %v)", err, n.refusals)
	}
	n.forward(float64(n.AdmitPackets() - n.NewEpisodePackets()))
	if err := n.admitFirstJoin("new-class"); err != nil {
		t.Fatalf("a join that reaches the measured line exactly was refused: %v", err)
	}
}

// fullNode is Singapore on 21 December: charged 36,000 packets/s, its whole budget, while it forwards 5,000.
func fullNode(t *testing.T) *Node {
	t.Helper()
	n := productionNode(t)
	for i := range 15 {
		n.holdClass(fmt.Sprint("class-", i), 3)
	}
	n.forward(5000)
	if charged := n.reservedPackets(); charged != n.cfg.PacketBudget {
		t.Fatalf("fifteen classes of three are charged %d; the scenario no longer fills the budget exactly", charged)
	}
	return n
}

func (n *Node) seat(id string, people int) {
	for range people {
		n.record(episodeKey{"tenant", id}).sessions[&Session{kind: ParticipantSession}] = struct{}{}
	}
}

// A running class never moves, so its fourth person is let in past the budget while the node forwards
// little, and refused once the measured line or growthShare is reached.
func TestARunningClassGrowsPastTheBudgetWhileTheNodeForwardsLittle(t *testing.T) {
	n := fullNode(t)
	n.seat("class-0", 3)
	if err := n.admitFirstJoin("class-0"); err != nil {
		t.Fatalf("a fourth person was refused by a node forwarding 5,000 of 36,000 packets/s: %v", err)
	}
	growth := n.episodeCharge(4) - n.episodeCharge(3)
	n.forward(float64(n.AdmitPackets() - growth + 1))
	if err := n.admitFirstJoin("class-0"); err == nil {
		t.Fatal("a fourth person was admitted past the measured line")
	}
	n.forward(5000)
	n.holdClass("grown-a", 10)
	n.holdClass("grown-b", 6)
	if room := int(growthShare*float64(n.cfg.PacketBudget)) - n.reservedPackets(); room < 0 || room >= growth {
		t.Fatalf("the node has %d packets/s left of growthShare; the scenario no longer reaches it", room)
	}
	if err := n.admitFirstJoin("class-0"); err == nil {
		t.Fatal("a fourth person was admitted past growthShare of the budget")
	}
}

// A recorder joins a running class on the same terms as a person: its tracks are taken past the budget
// while the measured line holds. Within the budget it never meets that line.
func TestARecorderJoinsARunningClassPastTheBudget(t *testing.T) {
	n := fullNode(t)
	recorder := &Session{node: n, kind: CaptureSession, scope: protocol.Scope{TenantID: "tenant", EpisodeID: "class-0", ParticipantID: "capture:r", Generation: 1}}
	n.record(episodeOf(recorder.scope)).sessions[recorder] = struct{}{}
	if _, err := n.reserveCapture(recorder, 300); err != nil {
		t.Fatalf("a recorder was refused by a node forwarding 5,000 of 36,000 packets/s: %v", err)
	}
	n.forward(float64(n.AdmitPackets()))
	if _, err := n.reserveCapture(recorder, 300); err == nil {
		t.Fatal("a recorder took a track past the budget and the measured line")
	}
	n.clearHold(episodeKey{"tenant", "class-14"})
	if _, err := n.reserveCapture(recorder, 300); err != nil {
		t.Fatalf("a recorder within the budget was refused at the measured line: %v", err)
	}
}

// The budget still bounds placement: a node whose classes grew past it refuses a new class's hold. A
// person whose class it already promised, or who reconnects, keeps their seat.
func TestANodePastItsBudgetTakesNoNewClassAndKeepsItsPromises(t *testing.T) {
	n := fullNode(t)
	n.seat("class-0", 4)
	if _, err := n.ReserveEpisode(protocol.ReserveEpisodeRequest{OperationID: "place", TenantID: "tenant", EpisodeID: "new-class", Generation: 1,
		Shape: protocol.EpisodeShape{Participants: 3, CamerasPerParticipant: 1}}); err == nil || n.refusals[RefusedNodeFull] != 1 {
		t.Fatalf("a node charged %d of %d held a new class (err %v)", n.reservedPackets(), n.cfg.PacketBudget, err)
	}
	if err := n.admitFirstJoin("class-1"); err != nil {
		t.Fatalf("the first person of a held class was refused after another class grew: %v", err)
	}
	for seated := range n.record(episodeKey{"tenant", "class-0"}).sessions {
		if err := n.admit(protocol.Scope{TenantID: "tenant", EpisodeID: "class-0", ParticipantID: "p", Generation: 2}, seated); err != nil {
			t.Fatalf("a reconnect was refused on a node past its budget: %v", err)
		}
		break
	}
}

// A node that restarts under 1.5 times its budget takes back every class it carried a minute earlier,
// even when no other node has room. A booking still stops at the budget.
func TestARestartedNodeRecoversEveryClassItGrewToCarry(t *testing.T) {
	before, sizes := fullNode(t), map[string]int{}
	for i := range 15 {
		id := fmt.Sprint("class-", i)
		before.seat(id, 3)
		sizes[id] = 3
	}
	for i := 0; before.admitFirstJoin(fmt.Sprint("class-", i%15)) == nil; i++ {
		id := fmt.Sprint("class-", i%15)
		before.seat(id, 1)
		sizes[id]++
	}
	limit, carried := int(growthShare*float64(before.cfg.PacketBudget)), before.reservedPackets()
	if carried <= limit-1500 {
		t.Fatalf("the classes grew to %d of %d; the scenario no longer fills the node", carried, limit)
	}

	after := productionNode(t)
	reserve := func(id string, participants int, allocation *int64) error {
		_, err := after.ReserveEpisode(protocol.ReserveEpisodeRequest{OperationID: "reserve-" + id, TenantID: "tenant", EpisodeID: id, Generation: 1, AllocationGeneration: allocation,
			Shape: protocol.EpisodeShape{Participants: participants, CamerasPerParticipant: 1, ScreenShare: true}})
		return err
	}
	moved := int64(2)
	for id, participants := range sizes {
		if err := reserve(id, participants, &moved); err != nil {
			t.Fatalf("a class of %d was refused by the restarted node at %d of the %d it carried: %v", participants, after.reservedPackets(), carried, err)
		}
	}
	if err := reserve("booking", 3, nil); err == nil {
		t.Fatal("a booking was held past the budget")
	}
	if err := after.admitFirstJoin("class-0"); err != nil {
		t.Fatalf("a person of a recovered class was refused: %v", err)
	}
}

// A join a hold already promised adds no charge, so it is admitted however busy the node is: a
// booked or recovering class gets the room it was promised.
func TestAJoinAHoldPromisedIgnoresTheMeasuredLine(t *testing.T) {
	n := productionNode(t)
	n.holdClass("booked", 4)
	n.forward(36000)
	if err := n.admitFirstJoin("booked"); err != nil {
		t.Fatalf("a join into its own hold was refused on a busy node: %v", err)
	}
}

func plannedEpisode(base float64, cameras ...float64) *episodeTick {
	episode := &episodeTick{base: base, ceiling: 20000, cameras: map[*publication]*plannedCamera{}}
	for _, cost := range cameras {
		episode.cameras[&publication{}] = &plannedCamera{cost: [planLevels]float64{planOpen: cost, planLowest: cost / 4}}
	}
	return episode
}

// While the Episodes' demand fits the budget each keeps its own ceiling. Past it, what the budget
// leaves after every base and the captures is shared in proportion to each Episode's camera demand,
// so the node stays under budget and every class lowers by the same share.
func TestTheBudgetIsSharedInProportionToCameraDemand(t *testing.T) {
	n := productionNode(t)
	roomy := map[episodeKey]*episodeTick{{"t", "a"}: plannedEpisode(2000, 3000), {"t", "b"}: plannedEpisode(2000, 3000)}
	n.shareBudget(roomy, 1000)
	for key, episode := range roomy {
		if episode.ceiling != 20000 {
			t.Fatalf("%v got ceiling %.0f with room for every demand, want its own 20,000", key, episode.ceiling)
		}
	}
	small, large := plannedEpisode(4000, 4000), plannedEpisode(6000, 4000, 4000)
	crowded := map[episodeKey]*episodeTick{{"t", "small"}: small, {"t", "large"}: large}
	// Captures of 20,000 and bases of 10,000 leave 6,000 for 12,000 of camera demand: half of each.
	n.shareBudget(crowded, 20000)
	room := 36000.0 - 20000 - 10000
	if got := small.ceiling + large.ceiling; got > 36000-20000+0.001 {
		t.Fatalf("ceilings sum to %.0f, over the %.0f the budget leaves", got, 36000.0-20000)
	}
	if small.ceiling-small.base != room/3 || large.ceiling-large.base != 2*room/3 {
		t.Fatalf("camera room small %.0f large %.0f, want %.0f and %.0f in proportion to demand", small.ceiling-small.base, large.ceiling-large.base, room/3, 2*room/3)
	}
	starved := map[episodeKey]*episodeTick{{"t", "a"}: plannedEpisode(15000, 4000)}
	n.shareBudget(starved, 25000)
	if got := starved[episodeKey{"t", "a"}].ceiling; got != 15000 {
		t.Fatalf("with no room left the ceiling is %.0f, want the base 15,000 so every camera pauses", got)
	}
}

// A reconnect replaces its Participant's own session, so the class does not grow and the node
// takes it back however busy it is, while a new Participant past the measured line is refused.
func TestAReconnectIgnoresTheMeasuredLine(t *testing.T) {
	n := productionNode(t)
	key := episodeKey{"tenant", "class"}
	rec := n.record(key)
	var seat *Session
	for range 3 {
		seat = &Session{kind: ParticipantSession}
		rec.sessions[seat] = struct{}{}
	}
	n.forward(float64(n.AdmitPackets()))
	scope := protocol.Scope{TenantID: "tenant", EpisodeID: "class", ParticipantID: "p", Generation: 2}
	n.mu.Lock()
	defer n.mu.Unlock()
	if err := n.admit(scope, seat); err != nil {
		t.Fatalf("a reconnect on a node at its measured line was refused: %v", err)
	}
	if err := n.admit(scope, nil); err == nil {
		t.Fatal("a new Participant past the measured line was admitted")
	}
}
