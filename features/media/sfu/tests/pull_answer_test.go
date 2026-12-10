package tests

import (
	"net/http"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// A pull's media reaches the subscriber only after its answer: on a 2G link a stream sent while the
// offer and answer cross would only compete with them (#1980). An answer later than a few seconds
// still lands, and an offer left unanswered past the negotiation timeout closes the session.
func TestPullSendsNothingBeforeTheAnswer(t *testing.T) {
	const negotiationTimeout = 4 * time.Second
	svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) {
		cfg.NegotiationTimeout = negotiationTimeout
	})
	conn := svc.createSession(t, "create-listener", scopeB)
	listener := newPeer(t)
	received := collect(listener)
	connectListener(t, svc, listener, conn)

	svc.grantSources(t, scopeA)
	publisherConn := svc.createSession(t, "create-publisher", scopeA)
	publisher := publishKnownMedia(t, svc, publisherConn, scopeA)
	defer publisher.stop()

	pulled := pullOffer(t, svc, conn, publisherConn)
	before := bytesReceived(t, listener)
	// Longer than the time a pre-answer stream needs to show: the publisher sends 100 packets a second per track.
	time.Sleep(negotiationTimeout / 2)
	if sent := bytesReceived(t, listener) - before; sent > 1000 {
		t.Fatalf("the SFU sent %d bytes of media before the pull was answered", sent)
	}
	answerOffer(t, svc, listener, conn, pulled)
	eventually(t, "audio and video after the answer", 5*time.Second, func() bool {
		return received.count(webrtc.RTPCodecTypeAudio) > 0 && received.count(webrtc.RTPCodecTypeVideo) > 0
	})

	silent := svc.createSession(t, "create-silent-listener", scopeB)
	connectListener(t, svc, newPeer(t), silent)
	pullOffer(t, svc, silent, publisherConn)
	eventually(t, "an unanswered offer closes the session", 2*negotiationTimeout, func() bool {
		status, _ := svc.callProblem(t, "/v1/sessions/"+silent+"/inspect", protocol.InspectRequest{Scope: scopeB}, nil)
		return status == http.StatusNotFound
	})
}

// connectListener connects a peer to session conn with one receive-only audio section, as the SDK's receive transport does.
func connectListener(t *testing.T, svc *service, listener *peer, conn string) {
	t.Helper()
	if _, err := listener.pc.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatal(err)
	}
	offer, err := listener.pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	description := listener.complete(t, offer)
	var response protocol.TracksResponse
	svc.mustCall(t, "/v1/sessions/"+conn+"/tracks", protocol.TracksRequest{OperationID: op(), Scope: scopeB, SessionDescription: &description}, &response)
	if err := listener.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: response.SessionDescription.SDP}); err != nil {
		t.Fatal(err)
	}
	eventually(t, "listener connected", 5*time.Second, func() bool {
		return listener.pc.ConnectionState() == webrtc.PeerConnectionStateConnected
	})
}

func pullOffer(t *testing.T, svc *service, conn, publisherConn string) protocol.TracksResponse {
	t.Helper()
	var pulled protocol.TracksResponse
	svc.mustCall(t, "/v1/sessions/"+conn+"/tracks", protocol.TracksRequest{OperationID: op(), Scope: scopeB, Tracks: []protocol.Track{
		{Location: protocol.LocationRemote, SessionID: publisherConn, TrackName: audioName},
		{Location: protocol.LocationRemote, SessionID: publisherConn, TrackName: videoName},
	}}, &pulled)
	if pulled.SessionDescription == nil || len(pulled.Tracks) != 2 {
		t.Fatalf("pull response: %+v", pulled)
	}
	return pulled
}

func answerOffer(t *testing.T, svc *service, listener *peer, conn string, pulled protocol.TracksResponse) {
	t.Helper()
	if err := listener.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: pulled.SessionDescription.SDP}); err != nil {
		t.Fatal(err)
	}
	answer, err := listener.pc.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	svc.mustCall(t, "/v1/sessions/"+conn+"/renegotiate", protocol.RenegotiateRequest{OperationID: op(), Scope: scopeB, SessionDescription: listener.complete(t, answer)}, nil)
}

// bytesReceived counts what reached the peer above ICE: DTLS, RTP and RTCP, but not the consent checks.
func bytesReceived(t *testing.T, p *peer) uint64 {
	t.Helper()
	stats, ok := p.pc.GetStats()["iceTransport"].(webrtc.TransportStats)
	if !ok {
		t.Fatal("no ICE transport stats")
	}
	return stats.BytesReceived
}
