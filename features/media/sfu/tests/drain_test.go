package tests

import (
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
	"github.com/q9labs/chalk/features/media/sfu/protocol/taptest"
)

// ready reads /readyz and returns the status with the body, which a draining node sends too.
func (s *service) ready(t *testing.T) (int, protocol.ReadyResponse) {
	t.Helper()
	response, err := s.client.Get(s.baseURL + "/readyz")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var ready protocol.ReadyResponse
	if err := json.NewDecoder(response.Body).Decode(&ready); err != nil {
		t.Fatalf("readiness answered %d without a state body: %v", response.StatusCode, err)
	}
	return response.StatusCode, ready
}

// The API renews standing source grants while no session is open, so a lease must show apart
// from the allocations a restart waits on, and a live session must still hold the drain.
func TestAStandingLeaseDoesNotHoldADrain(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	scope := scopeA

	svc.grantSources(t, scope)
	if status, ready := svc.ready(t); status != http.StatusOK || ready.Allocations != 0 || ready.SourceLeases == 0 {
		t.Fatalf("lease only: status %d state %+v, want no allocations and the lease reported apart", status, ready.DrainState)
	}

	svc.createSession(t, op(), scope)
	var drained protocol.DrainState
	svc.mustCall(t, "/v1/drain", nil, &drained)
	if drained.Allocations != 1 || !drained.Draining {
		t.Fatalf("drain with a live session answered %+v, want 1 allocation", drained)
	}
	if status, ready := svc.ready(t); status != http.StatusServiceUnavailable || ready.DrainState != drained {
		t.Fatalf("draining node: status %d state %+v, want 503 with %+v", status, ready.DrainState, drained)
	}
}

// The API places a class again when the draining node calls it new. One whose recording goes on must stay where it is
// recorded, or the people who come back are missing from it until another recorder has started.
func TestADrainingNodeTakesPeopleBackOnlyIntoAClassItRecords(t *testing.T) {
	path := filepath.Join(taptest.SocketDir(t, "sfudraintap"), "tap.sock")
	svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) { cfg.CaptureTapPath = path })
	recorded, other := scopeA, scopeC
	worker, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer worker.Close()
	for _, scope := range []protocol.Scope{recorded, other} {
		connection := svc.createSession(t, op(), scope)
		if scope == recorded {
			start, err := protocol.EncodeCaptureTapStart(protocol.CaptureTapStart{TapID: 7, TenantID: scope.TenantID, EpisodeID: scope.EpisodeID, Tracks: []protocol.CaptureTapTrackSelector{
				{Owner: connection, Track: audioName, Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio, Layer: protocol.CaptureTapLayerAuto},
			}})
			if err != nil {
				t.Fatal(err)
			}
			if err := protocol.WriteCaptureTapFrame(worker, start...); err != nil {
				t.Fatal(err)
			}
		}
		svc.mustCall(t, protocol.SessionActionRoute(connection, protocol.ActionRemove), protocol.RemoveSessionRequest{Scope: scope}, nil)
	}
	svc.mustCall(t, protocol.RouteDrain, nil, nil)
	// The class that is recorded holds the restart, the other does not.
	waitForAllocations(t, svc, 1)
	join := func(scope protocol.Scope) (int, string) {
		scope.Generation++
		return svc.call(t, protocol.RouteSessions, protocol.CreateSessionRequest{OperationID: op(), Scope: scope}, nil)
	}
	if status, code := join(other); status != http.StatusServiceUnavailable || code != protocol.CodeDraining {
		t.Fatalf("coming back to a class the node does not record: %d %q, want 503 draining", status, code)
	}
	// The worker's request has no answer, so the node may still be reading it.
	deadline := time.Now().Add(5 * time.Second)
	for status, code := join(recorded); status != http.StatusOK; status, code = join(recorded) {
		if time.Now().After(deadline) {
			t.Fatalf("coming back to a class that is being recorded: %d %q, want the node to take it", status, code)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestADrainingNodeWaitsForARecordingEverybodyLeft(t *testing.T) {
	path := filepath.Join(taptest.SocketDir(t, "sfudrainrec"), "tap.sock")
	svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) { cfg.CaptureTapPath = path })
	worker, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer worker.Close()
	start, err := protocol.EncodeCaptureTapStart(protocol.CaptureTapStart{TapID: 7, TenantID: scopeA.TenantID, EpisodeID: scopeA.EpisodeID, Tracks: []protocol.CaptureTapTrackSelector{
		{Owner: "left", Track: audioName, Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio, Layer: protocol.CaptureTapLayerAuto},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if err := protocol.WriteCaptureTapFrame(worker, start...); err != nil {
		t.Fatal(err)
	}
	svc.mustCall(t, protocol.RouteDrain, nil, nil)
	waitForAllocations(t, svc, 1)
	if err := worker.Close(); err != nil {
		t.Fatal(err)
	}
	waitForAllocations(t, svc, 0)
}

func waitForAllocations(t *testing.T, svc *service, want int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		_, ready := svc.ready(t)
		if ready.Allocations == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("the node holds %d allocations, want %d", ready.Allocations, want)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestDrainRequiresTheMatchingIncarnationWhenSpecified(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	_, ready := svc.ready(t)
	if !ready.DrainIfMatch {
		t.Fatal("readiness did not advertise the drain precondition")
	}
	setDrain := func(route, incarnation string, want int) {
		t.Helper()
		request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, svc.baseURL+route, nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("If-Match", strconv.Quote(incarnation))
		response, err := svc.client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != want {
			t.Fatalf("%s: got %d, want %d", route, response.StatusCode, want)
		}
	}
	setDrain(protocol.RouteDrainFenced, "different-boot", http.StatusPreconditionFailed)
	if _, after := svc.ready(t); after.Draining {
		t.Fatal("wrong incarnation drained the node")
	}
	setDrain(protocol.RouteDrainFenced, ready.NodeIncarnation, http.StatusOK)
	setDrain(protocol.RouteUndrainFenced, "different-boot", http.StatusPreconditionFailed)
	if _, after := svc.ready(t); !after.Draining {
		t.Fatal("wrong incarnation undrained the node")
	}
	setDrain(protocol.RouteUndrainFenced, ready.NodeIncarnation, http.StatusOK)
}

// A node whose logs stay in its journal looks healthy to every probe. Readiness says whether its
// trail leaves it, so the API can name the node in the store; before the node sets it, it is absent.
func TestReadinessSaysWhetherTheNodesLogsLeaveIt(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	if _, ready := svc.ready(t); ready.LogsExport != nil {
		t.Fatalf("logsExport = %v before the node reported it, want absent", *ready.LogsExport)
	}
	for _, on := range []bool{false, true} {
		svc.server.ReportLogsExport(on)
		if _, ready := svc.ready(t); ready.LogsExport == nil || *ready.LogsExport != on {
			t.Fatalf("logsExport = %v, want %v", ready.LogsExport, on)
		}
	}
}
