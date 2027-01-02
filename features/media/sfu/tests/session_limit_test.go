package tests

import (
	"net/http"
	"testing"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// A person and a fleet recorder, which joins over WebRTC, each take one session, and a hold takes what
// it promises. At the limit the node refuses the next session and /readyz leaves no room for a class.
func TestAPersonAFleetRecorderAndAHoldEachTakeSessions(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA")) // eight sessions
	svc.createSession(t, op(), scopeA)
	recorder := scopeA
	recorder.ParticipantID = "capture:recorder"
	svc.mustCall(t, protocol.RouteSessions, protocol.CreateSessionRequest{OperationID: op(), Scope: recorder, Kind: protocol.SessionKindCapture}, nil)
	svc.mustCall(t, protocol.RouteEpisodesReserve, protocol.ReserveEpisodeRequest{
		OperationID: op(), TenantID: scopeA.TenantID, EpisodeID: "booked", Generation: 1,
		Shape: protocol.EpisodeShape{Participants: 6, CamerasPerParticipant: 1}, TTLSeconds: 60,
	}, nil)
	if _, ready := svc.ready(t); ready.Sessions != 2 || ready.HeldSessions != 6 || ready.MaxSessions != 8 || ready.Taken() != ready.PacketBudget {
		t.Fatalf("sessions %d, held %d of %d, taken %d of %d: want 2 and 6 of 8 and no room", ready.Sessions, ready.HeldSessions, ready.MaxSessions, ready.Taken(), ready.PacketBudget)
	}
	next := scopeA
	next.ParticipantID = "one-more"
	if status, code := svc.call(t, protocol.RouteSessions, protocol.CreateSessionRequest{OperationID: op(), Scope: next}, nil); status < http.StatusBadRequest {
		t.Fatalf("a ninth session was let in (%d %s)", status, code)
	}
}

// The person past the Episode's limit is refused with the reason, so the API can tell them the call is full.
func TestThePersonPastTheEpisodesLimitIsToldItIsFull(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) { cfg.MaxEpisodeParticipants = 2 })
	join := func(episode, participant string) (int, protocol.ErrorBody) {
		scope := scopeA
		scope.EpisodeID, scope.ParticipantID = episode, participant
		return svc.callProblem(t, protocol.RouteSessions, protocol.CreateSessionRequest{OperationID: op(), Scope: scope}, nil)
	}
	for _, participant := range []string{"first", "second"} {
		if status, problem := join("full", participant); status >= http.StatusBadRequest {
			t.Fatalf("%s was refused: %d %+v", participant, status, problem)
		}
	}
	status, problem := join("full", "third")
	if status != http.StatusTooManyRequests || problem.Code != protocol.CodeCapacityExceeded || problem.Detail != protocol.DetailEpisodeFull {
		t.Fatalf("the third person got %d %+v, want 429 capacity_exceeded episode_full", status, problem)
	}
}
