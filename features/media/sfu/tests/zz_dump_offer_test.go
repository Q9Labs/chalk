package tests

import (
	"os"
	"testing"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

func TestDumpPullOffer(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	svc.grantSources(t, scopeA, scopeB)
	alice := &participant{name: "alice", scope: scopeA, link: newLink(t)}
	alice.peer = newMediaPeer(t, alice.link, true)
	alice.conn = svc.createSession(t, "create-alice", scopeA)
	alice.publish(t, svc, publishing{cameras: 1, chunks: [2]int{160, 160}})
	conn := svc.createSession(t, "create-bob", scopeB)
	var pulled protocol.TracksResponse
	svc.mustCall(t, "/v1/sessions/"+conn+"/tracks", protocol.TracksRequest{OperationID: op(), Scope: scopeB, Tracks: []protocol.Track{remote(alice, micName), remote(alice, cameraName)}}, &pulled)
	if err := os.WriteFile(os.Getenv("OFFER_OUT"), []byte(pulled.SessionDescription.SDP), 0o644); err != nil {
		t.Fatal(err)
	}
}
