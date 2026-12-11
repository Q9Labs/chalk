package tests

import (
	"bytes"
	"context"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

var (
	opusCodec = webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2, SDPFmtpLine: "minptime=10;useinbandfec=1"}
	redCodec  = webrtc.RTPCodecCapability{MimeType: "audio/red", ClockRate: 48000, Channels: 2, SDPFmtpLine: "111/111"}
)

// newAudioPeer is a peer that negotiates Opus and, like Chrome, offers RED after it.
func newAudioPeer(t *testing.T, red bool) *peer {
	t.Helper()
	engine := &webrtc.MediaEngine{}
	codecs := []webrtc.RTPCodecParameters{{RTPCodecCapability: opusCodec, PayloadType: 111}}
	if red {
		codecs = append(codecs, webrtc.RTPCodecParameters{RTPCodecCapability: redCodec, PayloadType: 63})
	}
	for _, codec := range codecs {
		if err := engine.RegisterCodec(codec, webrtc.RTPCodecTypeAudio); err != nil {
			t.Fatal(err)
		}
	}
	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	pc, err := webrtc.NewAPI(webrtc.WithMediaEngine(engine), webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	return &peer{pc: pc}
}

// redPacket is RED with one redundant block, the previous frame, before frame index.
func redPacket(index int) []byte {
	previous, current := payloadFor('a', index-1), payloadFor('a', index)
	return append([]byte{0x80 | 111, 960 >> 6, byte(960&0x3f)<<2 | byte(len(previous)>>8), byte(len(previous)), 111}, append(previous, current...)...)
}

// TestOpusInREDReachesEachSubscriberAsItNegotiated publishes as Chrome does: the answer must
// prefer RED so the browser sends it, a subscriber that negotiated RED gets each packet whole,
// and one with plain Opus only, like the recorder, gets the primary frame as Opus.
func TestOpusInREDReachesEachSubscriberAsItNegotiated(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	svc.grantSources(t, scopeA, scopeB, scopeD)
	publisherConn := svc.createSession(t, "create-red-publisher", scopeA)
	alice := newAudioPeer(t, true)
	mic, err := webrtc.NewTrackLocalStaticRTP(redCodec, "mic", scopeA.ParticipantID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := alice.pc.AddTrack(mic); err != nil {
		t.Fatal(err)
	}
	offer, err := alice.pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	pushOffer := alice.complete(t, offer)
	var pushed protocol.TracksResponse
	svc.mustCall(t, "/v1/sessions/"+publisherConn+"/tracks", protocol.TracksRequest{OperationID: op(), Scope: scopeA, SessionDescription: &pushOffer,
		Tracks: []protocol.Track{{Location: protocol.LocationLocal, Mid: alice.mid(t, mic), TrackName: audioName, Source: "microphone"}},
	}, &pushed)
	if pushed.SessionDescription == nil || len(pushed.Tracks) != 1 {
		t.Fatalf("push response: %+v", pushed)
	}
	if formats := audioFormats(pushed.SessionDescription.SDP); len(formats) == 0 || formats[0] != "63" {
		t.Fatalf("the answer's audio formats are %v; RED must come first for Chrome to send it", formats)
	}
	if err := alice.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: pushed.SessionDescription.SDP}); err != nil {
		t.Fatal(err)
	}

	bob, dave := newAudioPeer(t, true), newAudioPeer(t, false)
	bobReceived, daveReceived := collect(bob), collect(dave)
	pullAudio(t, svc, bob, svc.createSession(t, "create-red-subscriber", scopeB), scopeB, publisherConn)
	pullAudio(t, svc, dave, svc.createSession(t, "create-opus-subscriber", scopeD), scopeD, publisherConn)

	ctx, stop := context.WithCancel(context.Background())
	var sending sync.WaitGroup
	var sent atomic.Int64
	sending.Go(func() {
		for index := 1; ctx.Err() == nil; index++ {
			packet := &rtp.Packet{Header: rtp.Header{Version: 2, SequenceNumber: uint16(firstSequence + index), Timestamp: uint32(index * 960)}, Payload: redPacket(index)}
			if mic.WriteRTP(packet) == nil {
				sent.Add(1)
			}
			time.Sleep(10 * time.Millisecond)
		}
	})
	defer func() { stop(); sending.Wait() }()
	eventually(t, "audio at both subscribers", 5*time.Second, func() bool {
		return bobReceived.count(webrtc.RTPCodecTypeAudio) > 20 && daveReceived.count(webrtc.RTPCodecTypeAudio) > 20
	})

	for _, packet := range bobReceived.snapshot(webrtc.RTPCodecTypeAudio) {
		if want := redPacket(frameIndex(packet.Payload)); packet.PayloadType != 63 || !bytes.Equal(packet.Payload, want) {
			t.Fatalf("RED subscriber got payload type %d, %x; want 63 and %x", packet.PayloadType, packet.Payload, want)
		}
	}
	for _, packet := range daveReceived.snapshot(webrtc.RTPCodecTypeAudio) {
		if want := payloadFor('a', frameIndex(packet.Payload)); packet.PayloadType != 111 || !bytes.Equal(packet.Payload, want) {
			t.Fatalf("Opus subscriber got payload type %d, %x; want 111 and the primary frame %x", packet.PayloadType, packet.Payload, want)
		}
	}
}

// TestPublisherAnswerAsksForDTX publishes a microphone with and without RED, as Chrome and
// Firefox do, and shared tab audio: a microphone's answer must ask the browser for in-band
// FEC, DTX and a 28 kbps voice, because a browser configures its encoder from the answer,
// not its offer, while tab audio keeps the offer's parameters so music is not capped.
func TestPublisherAnswerAsksForDTX(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	svc.grantSources(t, scopeA)
	for _, tc := range []struct {
		source string
		red    bool
		fmtp   string
	}{
		{"microphone", true, "minptime=10;useinbandfec=1;usedtx=1;maxaveragebitrate=28000"},
		{"microphone", false, "minptime=10;useinbandfec=1;usedtx=1;maxaveragebitrate=28000"},
		{"screen_audio", true, "minptime=10;useinbandfec=1"},
	} {
		name := tc.source + "-" + strconv.FormatBool(tc.red)
		alice := newAudioPeer(t, tc.red)
		track, err := webrtc.NewTrackLocalStaticRTP(opusCodec, "audio", scopeA.ParticipantID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := alice.pc.AddTrack(track); err != nil {
			t.Fatal(err)
		}
		offer, err := alice.pc.CreateOffer(nil)
		if err != nil {
			t.Fatal(err)
		}
		pushOffer := alice.complete(t, offer)
		var pushed protocol.TracksResponse
		svc.mustCall(t, "/v1/sessions/"+svc.createSession(t, "create-dtx-publisher-"+name, scopeA)+"/tracks", protocol.TracksRequest{OperationID: op(), Scope: scopeA, SessionDescription: &pushOffer,
			Tracks: []protocol.Track{{Location: protocol.LocationLocal, Mid: alice.mid(t, track), TrackName: audioName + "-" + name, Source: tc.source}},
		}, &pushed)
		if pushed.SessionDescription == nil || len(pushed.Tracks) != 1 {
			t.Fatalf("%s push response: %+v", name, pushed)
		}
		if fmtp := audioFmtp(pushed.SessionDescription.SDP, "111"); fmtp != tc.fmtp {
			t.Fatalf("%s answer's Opus parameters are %q, want %q", name, fmtp, tc.fmtp)
		}
		if formats := audioFormats(pushed.SessionDescription.SDP); tc.red != (len(formats) > 0 && formats[0] == "63") {
			t.Fatalf("%s answer's audio formats are %v", name, formats)
		}
	}
}

// audioFmtp is the fmtp parameters of payloadType in sdp, or "".
func audioFmtp(sdp, payloadType string) string {
	for line := range strings.Lines(sdp) {
		if rest, ok := strings.CutPrefix(strings.TrimSpace(line), "a=fmtp:"+payloadType+" "); ok {
			return rest
		}
	}
	return ""
}

// frameIndex reads the index of the last frame in payload (see payloadFor), or -1.
func frameIndex(payload []byte) int {
	if len(payload) < 9 {
		return -1
	}
	return int(payload[len(payload)-7])<<8 | int(payload[len(payload)-6])
}

// audioFormats lists the payload types of the first audio section, in preference order.
func audioFormats(sdp string) []string {
	for line := range strings.Lines(sdp) {
		if fields := strings.Fields(line); len(fields) > 3 && fields[0] == "m=audio" {
			return fields[3:]
		}
	}
	return nil
}

// pullAudio subscribes listener to the publisher's microphone and answers the node's offer.
func pullAudio(t *testing.T, svc *service, listener *peer, conn string, scope protocol.Scope, publisherConn string) {
	t.Helper()
	var pulled protocol.TracksResponse
	svc.mustCall(t, "/v1/sessions/"+conn+"/tracks", protocol.TracksRequest{OperationID: op(), Scope: scope,
		Tracks: []protocol.Track{{Location: protocol.LocationRemote, SessionID: publisherConn, TrackName: audioName}},
	}, &pulled)
	if pulled.SessionDescription == nil || len(pulled.Tracks) != 1 {
		t.Fatalf("pull response: %+v", pulled)
	}
	if err := listener.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: pulled.SessionDescription.SDP}); err != nil {
		t.Fatal(err)
	}
	answer, err := listener.pc.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	svc.mustCall(t, "/v1/sessions/"+conn+"/renegotiate", protocol.RenegotiateRequest{OperationID: op(), Scope: scope, SessionDescription: listener.complete(t, answer)}, nil)
}
