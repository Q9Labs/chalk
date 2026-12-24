package tests

import (
	"net/http"
	"testing"
	"time"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// headers adds what the API sends beside the body.
type headers struct {
	next http.RoundTripper
	set  map[string]string
}

func (h headers) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	for name, value := range h.set {
		r.Header.Set(name, value)
	}
	return h.next.RoundTrip(r)
}

func (s *service) with(set map[string]string) *service {
	client := *s.client
	client.Transport = headers{next: s.client.Transport, set: set}
	return &service{baseURL: s.baseURL, client: &client}
}

// page is the service as a browser holding one credential reaches it.
func (s *service) page(credential string) *service {
	return s.with(map[string]string{protocol.HeaderHandOut: credential})
}

// seat asks for the Participant's session the way a new seat request does.
func (s *service) seat(t *testing.T, scope protocol.Scope) string {
	t.Helper()
	return s.with(map[string]string{protocol.HeaderReuseUnused: "true"}).createSession(t, op(), scope)
}

func gone(t *testing.T, svc *service, conn string, scope protocol.Scope) {
	t.Helper()
	status, code := svc.call(t, "/v1/sessions/"+conn+"/inspect", protocol.InspectRequest{Scope: scope}, nil)
	if status != http.StatusNotFound || code != protocol.CodeSessionGone {
		t.Fatalf("session %s answered %d %q, want it gone", conn, status, code)
	}
}

func TestASecondSeatRequestKeepsASessionNobodyUsedYet(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	scope := scopeIn("episode-handout", "student", 1)
	first := svc.seat(t, scope)
	if second := svc.seat(t, scope); second != first {
		t.Fatalf("the second request got %s and closed %s, which nobody had used", second, first)
	}
	if live := svc.sessions(t); live != 1 {
		t.Fatalf("%d live sessions, want 1", live)
	}

	// The page with the first answer connects.
	(&microphone{conn: first, scope: scope, peer: newPeer(t)}).publish(t, svc.page("first"), "mic")

	// The page with the second answer is told to ask for its own, and does not disturb the first.
	offer := protocol.TracksRequest{OperationID: op(), Scope: scope, Tracks: []protocol.Track{{Location: protocol.LocationRemote, SessionID: "x", TrackName: "mic"}}}
	if status, code := svc.page("second").call(t, "/v1/sessions/"+first+"/tracks", offer, nil); status != http.StatusNotFound || code != protocol.CodeSessionGone {
		t.Fatalf("the second page got %d %q, want the session gone", status, code)
	}
	if tracks := svc.inspect(t, first, scope); len(tracks) != 1 {
		t.Fatalf("the first page has %d tracks, want its microphone", len(tracks))
	}
}

func TestASeatRequestReplacesASessionABrowserUses(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	scope := scopeIn("episode-handout-used", "student", 1)
	first := svc.seat(t, scope)
	(&microphone{conn: first, scope: scope, peer: newPeer(t)}).publish(t, svc.page("first"), "mic")
	if second := svc.seat(t, scope); second == first {
		t.Fatal("a reloaded page got the session its old page still uses")
	}
	gone(t, svc, first, scope)
}

func TestAReplacementNeverReturnsTheSameSession(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	scope := scopeIn("episode-handout-replace", "student", 1)
	first := svc.seat(t, scope)
	if second := svc.createSession(t, op(), scope); second == first {
		t.Fatal("a caller that asked for another session got the one it holds")
	}
	gone(t, svc, first, scope)
}

func TestANewerGenerationNeverReusesASession(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	first := svc.seat(t, scopeIn("episode-handout-generation", "student", 1))
	if second := svc.seat(t, scopeIn("episode-handout-generation", "student", 2)); second == first {
		t.Fatal("a newer generation got the older generation's session")
	}
}

func TestAPageKeepsItsSessionWhenItsCredentialRenews(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	scope := scopeIn("episode-handout-renew", "student", 1)
	conn := svc.seat(t, scope)
	page := &microphone{conn: conn, scope: scope, peer: newPeer(t)}
	page.publish(t, svc.page("first"), "mic")
	// Only a session that was given out twice has a second page to refuse.
	page.publish(t, svc.page("renewed"), "mic-2")
}

func TestASecondSeatRequestRestartsTheConnectTimer(t *testing.T) {
	const connectTimeout = 2 * time.Second
	svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) { cfg.ConnectTimeout = connectTimeout })
	scope := scopeIn("episode-handout-timer", "student", 1)
	first := svc.seat(t, scope)
	time.Sleep(connectTimeout * 3 / 4)
	if svc.seat(t, scope) != first {
		t.Fatal("the second request got another session")
	}
	time.Sleep(connectTimeout / 2)
	if live := svc.sessions(t); live != 1 {
		t.Fatal("the session closed on the first request's timer")
	}
	time.Sleep(connectTimeout)
	gone(t, svc, first, scope)
}
