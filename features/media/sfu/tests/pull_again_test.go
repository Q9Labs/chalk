package tests

import (
	"sync"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// The recorder closes a track that sends nothing and pulls it again on the same
// connection. The new pull must carry media, and nobody else may lose a packet.
func TestATrackPulledAgainArrivesAndDisturbsNobody(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	alice := joinAndPublish(t, svc, scopeIn("pull-again", "alice", 1), "alice-mic")
	bob := joinAndPublish(t, svc, scopeIn("pull-again", "bob", 1), "bob-mic")
	recorder := join(t, svc, scopeIn("pull-again", "recorder", 1))
	var mu sync.Mutex
	received := map[string][]uint16{}
	recorder.peer.pc.OnTrack(func(remote *webrtc.TrackRemote, receiver *webrtc.RTPReceiver) {
		mid := receiver.RTPTransceiver().Mid()
		for {
			packet, _, err := remote.ReadRTP()
			if err != nil {
				return
			}
			mu.Lock()
			received[mid] = append(received[mid], packet.SequenceNumber)
			mu.Unlock()
		}
	})
	arrives := func(what, mid string) {
		t.Helper()
		eventually(t, what, 10*time.Second, func() bool { mu.Lock(); defer mu.Unlock(); return len(received[mid]) >= 10 })
	}
	aliceMid, bobMid := recorder.pull(t, svc, alice), recorder.pull(t, svc, bob)
	svc.grantSources(t, alice.scope)
	arrives("alice", aliceMid)
	for range 5 {
		svc.mustCall(t, "/v1/sessions/"+recorder.conn+"/tracks/close", protocol.CloseTracksRequest{
			OperationID: op(), Scope: recorder.scope, Force: true, ReceiveOnly: true, Tracks: []protocol.CloseTrack{{Mid: bobMid}},
		}, nil)
		again := recorder.pull(t, svc, bob)
		if again == bobMid {
			t.Fatalf("the new pull has the mid %s of the closed one", again)
		}
		bobMid = again
		time.Sleep(200 * time.Millisecond)
	}
	svc.grantSources(t, bob.scope)
	arrives("bob, who was silent until the last pull", bobMid)
	mu.Lock()
	defer mu.Unlock()
	for index, sequence := range received[aliceMid][1:] {
		if previous := received[aliceMid][index]; sequence != previous+1 {
			t.Fatalf("alice jumped from packet %d to %d while bob was pulled again", previous, sequence)
		}
	}
}
