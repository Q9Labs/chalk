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
		MaxEpisodeParticipants: 16, EpisodePacketCeiling: 11520, LargeCallParticipants: 6, SmallTileStreamCost: 90, ScreenStreamCost: 210,
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	return &Node{cfg: cfg, log: log, guard: newGuard(cfg.Guard, log), episodes: map[episodeKey]*episodeRecord{}, refusals: map[string]uint64{}, now: time.Now}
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
// even with room under the budget for its charge, and when the charges would pass the budget,
// however little the node forwards.
func TestAJoinIsRefusedPastTheMeasuredLineOrTheBudget(t *testing.T) {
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
	full := productionNode(t)
	full.holdClass("large-a", 10)
	full.holdClass("large-b", 10)
	full.holdClass("large-c", 10)
	full.holdClass("small", 2)
	if charged := 3*full.episodeCharge(10) + full.episodeCharge(2); charged+full.NewEpisodePackets() <= 36000 {
		t.Fatalf("three classes of 10 and one of 2 are charged %d; the scenario no longer fills the budget", charged)
	}
	full.forward(0)
	if err := full.admitFirstJoin("new-class"); err == nil {
		t.Fatal("a join past the budget's charges was admitted on an idle node")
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
