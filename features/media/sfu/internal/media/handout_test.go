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

func listeningNode(t *testing.T) *Node {
	t.Helper()
	n, err := NewNode(config.Config{
		UDPAddr: "127.0.0.1:0", AnnounceIPs: []string{"127.0.0.1"}, IncludeLoopback: true, ConnectTimeout: time.Minute, MaxSessions: 4, MaxEpisodeParticipants: 4,
		Guard:        config.Guard{MaxStealPercent: 100, MaxBusyPercent: 100, MaxSchedulerLatency: time.Minute, MaxPacerDropPercent: 100, MaxUDPErrorsPerSecond: 1000, Window: time.Minute},
		PacketBudget: 36000, EpisodePacketCeiling: 11520, VideoStreamCost: 300, CameraUplinkCost: 390, CamerasPerParticipant: 1, AudioStreamCost: 50, ScreenStreamCost: 210,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(n.Close)
	return n
}

// A caller may ask for the same seat again and again before its browser connects, each time under a
// new operation ID, and every ask keeps the unused session alive. The node remembers only so many
// of those IDs, and still answers a retry of the first and of the latest with the seat's session.
func TestRepeatedRequestsForAnUnusedSeatRememberABoundedNumberOfCreates(t *testing.T) {
	n := listeningNode(t)
	seat := protocol.Scope{TenantID: "tenant", EpisodeID: "class", ParticipantID: "student", Generation: 1}
	ask := func(operation string, reuseUnused bool) string {
		t.Helper()
		response, err := n.Create(operation, seat, ParticipantSession, nil, reuseUnused)
		if err != nil {
			t.Fatalf("create %s: %v", operation, err)
		}
		return response.ConnectionID
	}
	first := ask("first", true)
	latest := ""
	for i := range defaultReplayLimit + 1000 {
		latest = fmt.Sprint("again-", i)
		if got := ask(latest, true); got != first {
			t.Fatalf("request %d for the unused seat got %s, want %s", i, got, first)
		}
	}
	remembered := func() int {
		n.mu.Lock()
		defer n.mu.Unlock()
		return len(n.creates)
	}
	if got, most := remembered(), defaultReplayLimit+1; got > most {
		t.Fatalf("the node remembers %d creates for one unused seat, want at most %d", got, most)
	}

	session := n.lookup(first)
	if err := session.Claim("page"); err != nil {
		t.Fatal(err)
	}
	for _, operation := range []string{"first", latest} {
		if got := ask(operation, false); got != first {
			t.Fatalf("a retry of %s replaced the session a browser uses", operation)
		}
	}

	session.Close()
	for _, operation := range []string{"first", latest} {
		if got := ask(operation, false); got != first {
			t.Fatalf("a retry of %s made a second session after the seat's closed", operation)
		}
	}
	if got := remembered(); got > defaultReplayLimit {
		t.Fatalf("the node remembers %d creates of closed sessions, want at most %d", got, defaultReplayLimit)
	}
}
