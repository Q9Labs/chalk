package media

import (
	"context"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/sdp/v3"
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

// A phone that gathers continually keeps its ICE credentials when it moves from Wi-Fi to
// cellular: it checks the node from a new address and nominates that pair once the old
// path dies. The ICE-lite node must follow the new nomination at once, on the same
// session, rather than wait out its own disconnect and fail timers.
func TestNodeFollowsANominationFromANewNetwork(t *testing.T) {
	nodeSocket, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	nodeMux := ice.NewUDPMuxDefault(ice.UDPMuxParams{UDPConn: nodeSocket})
	t.Cleanup(func() { _ = nodeMux.Close() })
	factory, err := newPeerFactory(config.Config{IncludeLoopback: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	node, err := factory.newPeer(&udpShard{mux: nodeMux}, &transport{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = node.Close() })

	// The client's first network is a socket the test can take away, like Wi-Fi dropping.
	wifi, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	wifiMux := ice.NewUDPMuxDefault(ice.UDPMuxParams{UDPConn: wifi})
	t.Cleanup(func() { _ = wifiMux.Close() })
	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	settings.SetICEUDPMux(wifiMux)
	client, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	if _, err := client.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio); err != nil {
		t.Fatal(err)
	}

	selected := make(chan string, 8)
	failed := make(chan struct{})
	node.SCTP().Transport().ICETransport().OnSelectedCandidatePairChange(func(pair *webrtc.ICECandidatePair) {
		selected <- net.JoinHostPort(pair.Remote.Address, itoa(int(pair.Remote.Port)))
	})
	node.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
		if state == webrtc.ICEConnectionStateFailed {
			close(failed)
		}
	})
	answer := negotiate(t, client, node)
	if err := client.SetRemoteDescription(answer); err != nil {
		t.Fatal(err)
	}
	wifiAddress := wifi.LocalAddr().String()
	waitForSelected(t, selected, failed, wifiAddress)

	// Wi-Fi goes away. The phone checks the node from its cellular address with the
	// same credentials and nominates that pair.
	_ = wifi.Close()
	clientUfrag, clientPwd := iceCredentials(t, *client.LocalDescription())
	nodeUfrag, nodePwd := iceCredentials(t, answer)
	cellular, err := ice.NewAgentWithOptions(
		ice.WithLocalCredentials(clientUfrag, clientPwd),
		ice.WithNetworkTypes([]ice.NetworkType{ice.NetworkTypeUDP4}),
		ice.WithCandidateTypes([]ice.CandidateType{ice.CandidateTypeHost}),
		ice.WithIncludeLoopback(),
	)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cellular.Close() })
	cellularAddress := make(chan string, 1)
	if err := cellular.OnCandidate(func(candidate ice.Candidate) {
		if candidate != nil && candidate.Address() == "127.0.0.1" {
			select {
			case cellularAddress <- net.JoinHostPort(candidate.Address(), itoa(candidate.Port())):
			default:
			}
		}
	}); err != nil {
		t.Fatal(err)
	}
	for _, candidate := range iceCandidates(t, answer) {
		if err := cellular.AddRemoteCandidate(candidate); err != nil {
			t.Fatal(err)
		}
	}
	if err := cellular.GatherCandidates(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if _, err := cellular.Dial(ctx, nodeUfrag, nodePwd); err != nil {
		t.Fatalf("the cellular path did not connect to the node: %v", err)
	}
	// The node's own disconnect timer is 5 s; a follow inside that window proves it
	// took the nomination, not a timeout.
	waitForSelected(t, selected, failed, <-cellularAddress)
}

func waitForSelected(t *testing.T, selected <-chan string, failed <-chan struct{}, want string) {
	t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		select {
		case got := <-selected:
			if got == want {
				return
			}
		case <-failed:
			t.Fatalf("the node failed ICE before it selected %s", want)
		case <-deadline:
			t.Fatalf("the node did not select the pair to %s", want)
		}
	}
}

func iceCredentials(t *testing.T, description webrtc.SessionDescription) (string, string) {
	t.Helper()
	parsed, err := description.Unmarshal()
	if err != nil {
		t.Fatal(err)
	}
	var ufrag, pwd string
	for _, media := range parsed.MediaDescriptions {
		if value, ok := media.Attribute("ice-ufrag"); ok {
			ufrag = value
		}
		if value, ok := media.Attribute("ice-pwd"); ok {
			pwd = value
		}
	}
	if ufrag == "" || pwd == "" {
		t.Fatal("the description has no ICE credentials")
	}
	return ufrag, pwd
}

func iceCandidates(t *testing.T, description webrtc.SessionDescription) []ice.Candidate {
	t.Helper()
	parsed, err := description.Unmarshal()
	if err != nil {
		t.Fatal(err)
	}
	var candidates []ice.Candidate
	for _, media := range parsed.MediaDescriptions {
		for _, attribute := range media.Attributes {
			if attribute.Key != sdp.AttrKeyCandidate || strings.Contains(attribute.Value, " tcp ") {
				continue
			}
			candidate, err := ice.UnmarshalCandidate(attribute.Value)
			if err != nil {
				t.Fatal(err)
			}
			candidates = append(candidates, candidate)
		}
	}
	if len(candidates) == 0 {
		t.Fatal("the description has no ICE candidates")
	}
	return candidates
}

func itoa(port int) string { return strconv.Itoa(port) }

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
