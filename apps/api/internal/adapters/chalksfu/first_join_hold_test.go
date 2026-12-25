package chalksfu

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// callServer reserves packets as an SFU node does: an Episode is charged for the larger of its
// people and what its hold still promises, and a hold ends with its first joins or its TTL. Every
// fleet that shares one is an API replica.
type callServer struct {
	mu      sync.Mutex
	budget  int
	people  map[string]int
	holds   map[string]serverHold
	refuses bool // it answers no hold request, as a node that cannot be reached
}

type serverHold struct {
	participants int
	expires      time.Time
}

// charges is the episodePackets table a production node publishes since measured admission.
var charges = []int{1500, 1500, 2400, 3400, 4500, 5700, 7000, 8400, 9900, 11500, 13200, 15000, 16900, 18900, 21000, 23200}

func newCallServer() *callServer {
	return &callServer{budget: 36000, people: map[string]int{}, holds: map[string]serverHold{}}
}

func (s *callServer) hold(_ context.Context, _ *Adapter, request protocol.ReserveEpisodeRequest) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.refuses {
		return errors.New("no answer")
	}
	if s.people[request.EpisodeID] < request.Shape.Participants {
		s.holds[request.EpisodeID] = serverHold{request.Shape.Participants, time.Now().Add(time.Duration(request.TTLSeconds) * time.Second)}
	}
	return nil
}

func (s *callServer) join(episode string, people int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.people[episode] = people
	if people >= s.holds[episode].participants {
		delete(s.holds, episode)
	}
}

func (s *callServer) reserved() (total int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sizes := map[string]int{}
	for episode, people := range s.people {
		sizes[episode] = people
	}
	for episode, hold := range s.holds {
		if time.Now().Before(hold.expires) {
			sizes[episode] = max(sizes[episode], hold.participants)
		}
	}
	for _, size := range sizes {
		total += charges[size-1]
	}
	return total
}

// replica is one API process placing on the server, with a first probe already read.
func (s *callServer) replica(t *testing.T) *Fleet {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a"})
	fleet.reserveHold = s.hold
	s.answer(fleet)
	return fleet
}

func (s *callServer) answer(fleets ...*Fleet) {
	for _, fleet := range fleets {
		ready := protocol.ReadyResponse{
			Protocol: protocol.WireProtocol, NodeIncarnation: "0a1b2c3d", PacketBudget: s.budget, ReservedPackets: s.reserved(),
			NewEpisodePackets: charges[0], EpisodePackets: charges,
		}
		fleet.mu.Lock()
		fleet.record(context.Background(), "sfu-a", ready, time.Now())
		fleet.mu.Unlock()
	}
}

// pass lets seconds go by with every fleet reading a probe each second.
func (s *callServer) pass(seconds int, fleets ...*Fleet) {
	for range seconds {
		time.Sleep(probeInterval)
		synctest.Wait()
		s.answer(fleets...)
	}
}

func placeUnbooked(fleet *Fleet, class int) bool {
	_, room := fleet.Place(mediaplane.PlacementRequest{TenantID: "tenant-1", EpisodeID: fmt.Sprint("episode-", class)})
	synctest.Wait()
	return room
}

// The 24 December rehearsal: classes of three started seconds apart on one 36,000 packets/s node.
// It reported the nine that were running, and each was charged again for 30 s, so placement
// refused the tenth with 21,600 reserved. Ten classes within 25 s all fit.
func TestTenUnbookedClassesWithin25SecondsFillTheNodeTheyFitOn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := newCallServer()
		fleet := server.replica(t)
		started := time.Now()
		for class := range 10 {
			if class > 0 {
				server.pass(2+class%2, fleet) // 2 and 3 s in turn
			}
			if !placeUnbooked(fleet, class) {
				t.Fatalf("class %d was refused after %s with %d of %d packets/s reserved", class+1, time.Since(started), server.reserved(), server.budget)
			}
			server.join(fmt.Sprint("episode-", class), 3)
		}
		if took := time.Since(started); took > 25*time.Second {
			t.Fatalf("the ten classes took %s, want at most 25 s", took)
		}
	})
}

// A class nobody has joined yet is on no node's count of its people, so only its hold tells the
// other API replica about it. Two replicas in turn place exactly what the node holds.
func TestTwoReplicasDoNotOverfillANodeWithClassesNobodyJoinedYet(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := newCallServer()
		replicas := []*Fleet{server.replica(t), server.replica(t)}
		placed := 0
		for class := range 28 {
			if placeUnbooked(replicas[class%2], class) {
				placed++
			}
			server.pass(1, replicas...)
			if reserved := server.reserved(); reserved > server.budget {
				t.Fatalf("%d classes reserve %d of %d packets/s", placed, reserved, server.budget)
			}
		}
		if want := server.budget / charges[0]; placed != want {
			t.Fatalf("two replicas placed %d classes on a node with room for %d", placed, want)
		}
	})
}

// A probe read before the node answered the hold, or so soon after that it may have been sent
// before, does not show the class, so the class stays charged. A burst on one old probe places what
// the node holds and no more.
func TestAProbeTooOldToShowAClassKeepsItCharged(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := newCallServer()
		fleet := server.replica(t)
		empty := fleet.loads["sfu-a"]
		fits := server.budget / charges[0]
		for class := range fits {
			if !placeUnbooked(fleet, class) {
				t.Fatalf("class %d of %d was refused", class+1, fits)
			}
		}
		time.Sleep(probeTimeout)
		empty.at = time.Now()
		fleet.mu.Lock()
		fleet.loads["sfu-a"] = empty // answered now, read on the node before the burst
		fleet.mu.Unlock()
		if placeUnbooked(fleet, fits) {
			t.Fatal("a probe that does not show the burst made room for one more class")
		}
	})
}

// A node that never acknowledged the hold may not report the class, so the class stays charged for
// inflightTTL, and no longer.
func TestAClassWhoseHoldGotNoAnswerStaysChargedForInflightTTL(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := newCallServer()
		server.refuses = true
		fleet := server.replica(t)
		placeUnbooked(fleet, 0)
		charged := func() int {
			fleet.mu.Lock()
			defer fleet.mu.Unlock()
			packets, _ := fleet.charged("sfu-a", fleet.loads["sfu-a"])
			return packets
		}
		server.pass(int(inflightTTL/time.Second), fleet)
		if got := charged(); got != charges[0] {
			t.Fatalf("charged %d after %s without an answer, want the first join %d", got, inflightTTL, charges[0])
		}
		server.pass(1, fleet)
		if got := charged(); got != 0 {
			t.Fatalf("charged %d past %s, want 0", got, inflightTTL)
		}
	})
}
