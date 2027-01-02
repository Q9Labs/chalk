package chalksfu

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// A node can run out of sessions while its packets are nearly free. A new class then goes to another
// node, and with no other node it is refused for room, which is what asks for a window node.
func TestANodeOutOfSessionsGetsNoNewClass(t *testing.T) {
	outOfSessions := func(fleet *Fleet) *Fleet {
		fleet.mu.Lock()
		defer fleet.mu.Unlock()
		fleet.record(t.Context(), "sfu-a", protocol.ReadyResponse{
			Protocol: protocol.WireProtocol, NodeIncarnation: "0a1b2c3d", PacketBudget: 36000, ReservedPackets: 3000, AdmitPackets: 32400,
			NewEpisodePackets: sizes[0], EpisodePackets: sizes, Sessions: 124, HeldSessions: 4, MaxSessions: 128,
		}, time.Now())
		return fleet
	}
	for _, expected := range []int{0, 3} {
		fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000}, testNode{id: "sfu-b", budget: 36000, reserved: 20000})
		if got := place(t, outOfSessions(fleet), expected); got.Node != "sfu-b" {
			t.Errorf("a class of %d went to %s, want sfu-b, the only node with sessions left", expected, got.Node)
		}
		alone, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000})
		if got, room := outOfSessions(alone).Place(mediaplane.PlacementRequest{Expected: expected}); room || got.Reason != mediaplane.PlacementOverflowNoRoom {
			t.Errorf("a class of %d with no other node got %+v, want a refusal for room", expected, got)
		}
	}
}

// The window controller reads a node through the same Taken, so it opens a node for the
// next class when every node is out of sessions, and none while they have sessions left.
func TestTheWindowPlanOpensANodeWhenSessionsRunOut(t *testing.T) {
	for sessions, want := range map[string]int{"128": 1, "10": 0} {
		server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"protocol":3,"revision":"rev","draining":false,"allocations":0,"cleanupDebt":0,"drainIfMatch":true,"nodeIncarnation":"0a1b2c3d","packetBudget":36000,
				"reservedPackets":3000,"admitPackets":32400,"episodePackets":[1500,1500,2400,3400],"maxSessions":128,"sessions":` + sessions + `}`))
		}))
		defer server.Close()
		control, err := WindowControl{client: server.Client()}.WithStanding(config.ChalkSFUConfig{ApplicationID: "test", ServerName: "sfu", RequestTimeout: time.Second},
			[]config.ChalkSFUNode{{ID: "standing", ControlURL: server.URL}})
		if err != nil {
			t.Fatal(err)
		}
		plan := sfufleet.PlanPackets(sfufleet.Demand{Pending: []sfufleet.PendingClass{{Expected: 3}}}, control.StandingSupply(t.Context()), WindowPacketBudget, time.Now(), sfufleet.Lookahead)
		if plan.NewNodes != want {
			t.Errorf("%s of 128 sessions: the plan opens %d nodes, want %d", sessions, plan.NewNodes, want)
		}
	}
}
