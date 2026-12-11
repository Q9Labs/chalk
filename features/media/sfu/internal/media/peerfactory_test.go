package media

import (
	"net"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
)

// A browser starts DTLS on the first pair that answers its check but nominates
// a pair only on a later check, about a second on. The node must connect on the
// first check, not wait for the nomination, or every join pays that second.
func TestNodeConnectsOnTheFirstCheckBeforeTheNomination(t *testing.T) {
	const nominationDelay = 3 * time.Second
	socket, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	mux := ice.NewUDPMuxDefault(ice.UDPMuxParams{UDPConn: socket})
	t.Cleanup(func() { _ = mux.Close() })
	factory, err := newPeerFactory(config.Config{IncludeLoopback: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	node, err := factory.newPeer(&udpShard{mux: mux}, &transport{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = node.Close() })

	// The client nominates its host pair only after nominationDelay, like a browser's slow second check.
	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	settings.SetHostAcceptanceMinWait(nominationDelay)
	client, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	if _, err := client.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio); err != nil {
		t.Fatal(err)
	}

	connected := make(chan struct{})
	node.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
		if state == webrtc.ICEConnectionStateConnected {
			close(connected)
		}
	})
	answer := negotiate(t, client, node)
	started := time.Now()
	if err := client.SetRemoteDescription(answer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-connected:
		if waited := time.Since(started); waited >= nominationDelay {
			t.Fatalf("the node connected after %v, on the nomination", waited)
		}
	case <-time.After(nominationDelay):
		t.Fatalf("the node did not connect within %v, before the client nominated", nominationDelay)
	}
}

// negotiate sends the client's offer, with its candidates, to the node and returns the node's answer.
func negotiate(t *testing.T, client, node *webrtc.PeerConnection) webrtc.SessionDescription {
	t.Helper()
	offer, err := client.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(client)
	if err := client.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	<-gathered
	if err := node.SetRemoteDescription(*client.LocalDescription()); err != nil {
		t.Fatal(err)
	}
	answer, err := node.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered = webrtc.GatheringCompletePromise(node)
	if err := node.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	<-gathered
	return *node.LocalDescription()
}
