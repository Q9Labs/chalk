package tests

import (
	"net/http"
	"testing"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// A removal ends the whole connection, not only what the Participant sends: a modified client that
// ignores the removal must stop receiving too, and only a later entry may come back.
func TestRemovedParticipantStopsReceiving(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	episode := "episode-kick"
	alice := joinAndPublish(t, svc, scopeIn(episode, "alice", 1), "alice-mic")
	svc.control(t, episode, grant("alice", 1))
	kicked := join(t, svc, scopeIn(episode, "mallory", 2))
	kicked.pull(t, svc, alice)
	kicked.hears(t, "audio before the removal", 20)

	remove := func(scope protocol.Scope) {
		t.Helper()
		if status, code := svc.call(t, protocol.RouteParticipantsRemove, protocol.RemoveParticipantRequest{Scope: scope}, nil); status != http.StatusNoContent {
			t.Fatalf("remove %+v: status %d code %q", scope, status, code)
		}
	}
	gone := func(l *listener) bool {
		status, code := svc.call(t, "/v1/sessions/"+l.conn+"/inspect", protocol.InspectRequest{Scope: l.scope}, nil)
		return status == http.StatusNotFound && code == protocol.CodeSessionGone
	}

	remove(scopeIn(episode, "mallory", 1))
	if gone(kicked) {
		t.Fatal("a removal of an older generation closed the live session")
	}
	remove(kicked.scope)
	if !gone(kicked) {
		t.Fatal("the removed Participant still has a session")
	}
	kicked.silent(t, "after the removal")
	remove(kicked.scope)                        // the retry after a lost answer
	remove(scopeIn(episode, "never-joined", 1)) // nothing to close

	for _, scope := range []protocol.Scope{kicked.scope, scopeIn(episode, "never-joined", 1)} {
		status, code := svc.call(t, protocol.RouteSessions, protocol.CreateSessionRequest{OperationID: op(), Scope: scope}, nil)
		if status != http.StatusConflict || code != protocol.CodeStaleGeneration {
			t.Fatalf("a create delayed past the removal of %+v: status %d code %q", scope, status, code)
		}
	}

	rejoined := join(t, svc, scopeIn(episode, "mallory", 3))
	rejoined.pull(t, svc, alice)
	remove(kicked.scope) // a late retry of the first removal
	rejoined.hears(t, "audio after a new entry", 20)
}
