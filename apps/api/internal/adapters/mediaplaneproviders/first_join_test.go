package mediaplaneproviders

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// nearestNodes stands in for the fleet: each country's nearest node with room, absent when the
// provisional node is already the nearest.
type nearestNodes map[string]mediaplane.Placement

func (n nearestNodes) PlaceNearer(request mediaplane.PlacementRequest, from mediaplane.Allocation) (mediaplane.Placement, bool) {
	placement, ok := n[request.Country]
	return placement, ok && placement.Node != from.Node
}

func (n nearestNodes) Region(node string) string {
	for _, placement := range n {
		if placement.Node == node {
			return placement.Region
		}
	}
	return "sgp1"
}

var nearest = nearestNodes{
	"SA": {Node: "sfu-fra", Incarnation: "f1", Region: "fra1", Reason: mediaplane.PlacementPrimary, Expected: 6},
	"GB": {Node: "sfu-lon", Incarnation: "l1", Region: "lon1", Reason: mediaplane.PlacementPrimary, Expected: 6},
}

// storedEpisode stands in for the Episode row and its first-join mark, with the database's
// one-claim semantics: the first settle deletes the mark, and a move commits only from generation 0.
type storedEpisode struct {
	EpisodeRecovery
	mu        sync.Mutex
	binding   mediaplane.Binding
	pending   bool
	booked    int
	refuseAll bool
	settles   int
}

func (s *storedEpisode) FirstJoinPlacement(context.Context, utilities.ID, utilities.ID) (int, bool, int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.booked, s.pending, s.binding.Generation, nil
}

func (s *storedEpisode) SettleFirstJoinPlacement(_ context.Context, _, _ utilities.ID, next *mediaplane.Binding) (bool, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.settles++
	if next != nil && s.refuseAll {
		return false, false, errors.New("window node draining")
	}
	if !s.pending {
		return false, false, nil
	}
	s.pending = false
	if next == nil || s.binding.Generation != 0 {
		return true, false, nil
	}
	s.binding = *next
	return true, true, nil
}

func (s *storedEpisode) Binding(context.Context, utilities.ID, utilities.ID) (*mediaplane.Binding, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	binding := s.binding
	return &binding, nil
}

// provisional is a class of 6 a Tenant's server created from Pakistan, placed in Singapore.
func provisional(t *testing.T) (*storedEpisode, firstJoin) {
	t.Helper()
	binding, err := mediaplane.NewBinding(mediaplane.ProviderChalkSFU, mediaplane.BindingSourceDeploymentDefault, "pool-a")
	if err != nil {
		t.Fatal(err)
	}
	if binding, err = binding.Placed(mediaplane.Placement{Node: "sfu-sgp", Incarnation: "s1", Reason: mediaplane.PlacementPrimary, Expected: 6}); err != nil {
		t.Fatal(err)
	}
	stored := &storedEpisode{binding: binding, pending: true, booked: 6}
	return stored, firstJoin{fleet: nearest, recovery: stored}
}

func joinFrom(country string) context.Context {
	return mediaplane.WithCallerCountry(context.Background(), country)
}

var tenantID, episodeID utilities.ID

// A class a booking server created from Pakistan moves to Frankfurt when its first person joins from
// Saudi Arabia, and every later join, from anywhere, follows it there.
func TestAServerCreatedClassMovesToItsFirstJoinersRegion(t *testing.T) {
	stored, join := provisional(t)
	placed, moved := join.settle(joinFrom("SA"), tenantID, episodeID, stored.binding)
	if !moved || placed.Node != "sfu-fra" || placed.NodeIncarnation != "f1" || placed.Generation != 1 || placed.ExpectedParticipants != 6 {
		t.Fatalf("the first join from SA placed %+v (moved %t), want sfu-fra at generation 1 sized 6", placed, moved)
	}
	if owed := placed.Retirements(); len(owed) != 1 || owed[0] != (mediaplane.Allocation{Node: "sfu-sgp", Incarnation: "s1"}) {
		t.Errorf("the move owes %+v, want a retire of the provisional sfu-sgp allocation", owed)
	}
	if stored.pending || stored.binding.Node != "sfu-fra" {
		t.Fatalf("stored %+v pending %t, want sfu-fra and no mark", stored.binding, stored.pending)
	}
	for _, country := range []string{"PK", "GB", ""} {
		if later, moved := join.settle(joinFrom(country), tenantID, episodeID, stored.binding); moved || later.Node != "sfu-fra" {
			t.Errorf("a later join from %q got %s (moved %t), want sfu-fra", country, later.Node, moved)
		}
	}
}

// A Tenant's server admits a receive-only participant, which creates their SFU session on the
// provisional node. That admission's resolve claims the placement where it is, so the participant's
// device signalling from Saudi Arabia afterwards never moves the class away from their session.
func TestAServerAdmissionKeepsTheClassWhereItsSessionIs(t *testing.T) {
	stored, join := provisional(t)
	placed, moved := join.settle(context.Background(), tenantID, episodeID, stored.binding)
	if moved || placed.Node != "sfu-sgp" || stored.pending || stored.settles != 1 {
		t.Fatalf("a server admission placed %s (moved %t, pending %t, settles %d), want sfu-sgp claimed", placed.Node, moved, stored.pending, stored.settles)
	}
	if placed, moved := join.settle(joinFrom("SA"), tenantID, episodeID, stored.binding); moved || placed.Node != "sfu-sgp" {
		t.Fatalf("the admitted device's first signal from SA moved the class to %s, stranding its session", placed.Node)
	}
}

// A waiting-room request only checks the SDK and creates no session, and its caller may never be
// admitted, so it leaves the placement for the first join that creates a session: a public invite
// guest from Saudi Arabia still moves the class to Frankfurt.
func TestAWaitingRoomRequestLeavesThePlacementUnsettled(t *testing.T) {
	stored, join := provisional(t)
	for _, ctx := range []context.Context{mediaplane.ForCompatibilityCheck(context.Background()), mediaplane.ForCompatibilityCheck(joinFrom("PK"))} {
		if placed, moved := join.settle(ctx, tenantID, episodeID, stored.binding); moved || placed.Node != "sfu-sgp" || !stored.pending || stored.settles != 0 {
			t.Fatalf("a compatibility check placed %s (moved %t, pending %t, settles %d), want the placement untouched", placed.Node, moved, stored.pending, stored.settles)
		}
	}
	if placed, moved := join.settle(joinFrom("SA"), tenantID, episodeID, stored.binding); !moved || placed.Node != "sfu-fra" {
		t.Fatalf("the first guest from SA after a waiting-room request got %s (moved %t), want sfu-fra", placed.Node, moved)
	}
}

// A first join from the provisional region, or of unknown country, claims the placement where it is,
// so a later join from elsewhere never moves a class people are already in.
func TestAFirstJoinNearTheProvisionalNodeKeepsIt(t *testing.T) {
	for _, country := range []string{"PK", ""} {
		stored, join := provisional(t)
		if placed, moved := join.settle(joinFrom(country), tenantID, episodeID, stored.binding); moved || placed.Node != "sfu-sgp" || stored.pending {
			t.Fatalf("a first join from %q placed %s (moved %t, pending %t), want sfu-sgp claimed", country, placed.Node, moved, stored.pending)
		}
		if placed, moved := join.settle(joinFrom("SA"), tenantID, episodeID, stored.binding); moved || placed.Node != "sfu-sgp" {
			t.Errorf("a second join from SA moved the class to %s", placed.Node)
		}
	}
}

// Two people joining first at once, from Saudi Arabia and the UK, both get one placement.
func TestConcurrentFirstJoinsFollowOnePlacement(t *testing.T) {
	for range 200 {
		stored, join := provisional(t)
		read := stored.binding
		var wait sync.WaitGroup
		got := make([]mediaplane.Binding, 2)
		for i, country := range []string{"SA", "GB"} {
			wait.Go(func() { got[i], _ = join.settle(joinFrom(country), tenantID, episodeID, read) })
		}
		wait.Wait()
		if got[0].Node != got[1].Node || got[0].Generation != got[1].Generation || got[0].Node != stored.binding.Node {
			t.Fatalf("concurrent first joins split: %s/%d and %s/%d, stored %s", got[0].Node, got[0].Generation, got[1].Node, got[1].Generation, stored.binding.Node)
		}
	}
}

// A join that read the Episode before another first join moved it follows the move.
func TestAStaleReadFollowsTheStoredPlacement(t *testing.T) {
	stored, join := provisional(t)
	read := stored.binding
	join.settle(joinFrom("SA"), tenantID, episodeID, read)
	if placed, _ := join.settle(joinFrom("PK"), tenantID, episodeID, read); placed.Node != "sfu-fra" || placed.Generation != 1 {
		t.Fatalf("a join holding the provisional read got %s/%d, want sfu-fra/1", placed.Node, placed.Generation)
	}
}

// When the move cannot commit, the class stays where it was placed and the placement is claimed.
func TestARefusedMoveKeepsTheProvisionalPlacement(t *testing.T) {
	stored, join := provisional(t)
	stored.refuseAll = true
	placed, moved := join.settle(joinFrom("SA"), tenantID, episodeID, stored.binding)
	if moved || placed.Node != "sfu-sgp" || stored.pending {
		t.Fatalf("a refused move placed %s (moved %t, pending %t), want sfu-sgp claimed", placed.Node, moved, stored.pending)
	}
}
