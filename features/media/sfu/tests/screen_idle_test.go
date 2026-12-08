package tests

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

const slowScreenName = "alice-screen"

// screenShare is one publisher sharing a VP8 screen and one subscriber receiving it.
type screenShare struct {
	svc              *service
	conn, mid        string
	send             func() // sends the next frame: a key frame when asked for one, otherwise a delta frame
	keyframeRequests *atomic.Int64
	received         *receiver
}

// shareScreen publishes a VP8 track from source, subscribes to it, and returns once the subscriber
// receives it.
func shareScreen(t *testing.T, source string) *screenShare {
	t.Helper()
	svc := startService(t, newAuthority(t, "chalk test CA"))
	svc.grantSources(t, scopeA, scopeB)

	alice := newPeer(t)
	screen, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000}, "screen", scopeA.ParticipantID)
	if err != nil {
		t.Fatal(err)
	}
	sender, err := alice.pc.AddTrack(screen)
	if err != nil {
		t.Fatal(err)
	}
	// The publisher answers a key frame request with a key frame on its next frame, as an encoder does.
	var keyframeRequests atomic.Int64
	var wantKeyframe atomic.Bool
	go func() {
		for {
			packets, _, err := sender.ReadRTCP()
			if err != nil {
				return
			}
			for _, packet := range packets {
				if _, ok := packet.(*rtcp.PictureLossIndication); ok {
					keyframeRequests.Add(1)
					wantKeyframe.Store(true)
				}
			}
		}
	}()
	offer, err := alice.pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	pushOffer := alice.complete(t, offer)
	mid := alice.mid(t, screen)
	publisherConn := svc.createSession(t, "create-screen-publisher", scopeA)
	var pushed protocol.TracksResponse
	svc.mustCall(t, "/v1/sessions/"+publisherConn+"/tracks", protocol.TracksRequest{OperationID: op(), Scope: scopeA, SessionDescription: &pushOffer,
		Tracks: []protocol.Track{{Location: protocol.LocationLocal, Mid: mid, TrackName: slowScreenName, Source: source}},
	}, &pushed)
	if pushed.SessionDescription == nil || len(pushed.Tracks) != 1 || len(pushed.TrackErrors) != 0 {
		t.Fatalf("push response: %+v", pushed)
	}
	if err := alice.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: pushed.SessionDescription.SDP}); err != nil {
		t.Fatal(err)
	}

	index := 0
	send := func() {
		header := byte(0x01) // a delta frame
		if index == 0 || wantKeyframe.Swap(false) {
			header = 0x00
		}
		packet := &rtp.Packet{
			Header:  rtp.Header{Version: 2, PayloadType: 96, SequenceNumber: uint16(firstSequence + index), Timestamp: uint32(index) * 180000, Marker: true},
			Payload: []byte{0x10, header, byte(index >> 8), byte(index)},
		}
		if err := screen.WriteRTP(packet); err != nil {
			t.Error(err)
		}
		index++
	}
	// Keep the screen live while the subscriber connects, as a moving screen would.
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	warming := make(chan struct{})
	go func() {
		defer close(warming)
		ticker := time.NewTicker(50 * time.Millisecond)
		defer ticker.Stop()
		for ctx.Err() == nil {
			<-ticker.C
			send()
		}
	}()

	subscriberConn := svc.createSession(t, "create-screen-subscriber", scopeB)
	bob := newPeer(t)
	received := collect(bob)
	var pulled protocol.TracksResponse
	svc.mustCall(t, "/v1/sessions/"+subscriberConn+"/tracks", protocol.TracksRequest{OperationID: op(), Scope: scopeB,
		Tracks: []protocol.Track{{Location: protocol.LocationRemote, SessionID: publisherConn, TrackName: slowScreenName}},
	}, &pulled)
	if pulled.SessionDescription == nil || len(pulled.Tracks) != 1 || len(pulled.TrackErrors) != 0 {
		t.Fatalf("pull response: %+v", pulled)
	}
	if err := bob.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: pulled.SessionDescription.SDP}); err != nil {
		t.Fatal(err)
	}
	answer, err := bob.pc.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	answerSDP := bob.complete(t, answer)
	svc.mustCall(t, "/v1/sessions/"+subscriberConn+"/renegotiate", protocol.RenegotiateRequest{OperationID: op(), Scope: scopeB, SessionDescription: answerSDP}, nil)
	eventually(t, "the subscriber receiving the live screen", 10*time.Second, func() bool { return received.count(webrtc.RTPCodecTypeVideo) > 0 })
	stop()
	<-warming
	return &screenShare{svc: svc, conn: publisherConn, mid: mid, send: send, keyframeRequests: &keyframeRequests, received: received}
}

// A static slide makes the browser send a screen frame only every couple of seconds. The node
// must forward each of them as it comes: a quiet second is not a paused source, so it must not
// pause the subscription, drop the next delta frame or ask the publisher for a key frame.
func TestSlowScreenShareForwardsEveryFrameWithoutKeyframeRequests(t *testing.T) {
	const frameEvery, frames = 2 * time.Second, 5
	share := shareScreen(t, "screen")
	svc, received, keyframeRequests, send := share.svc, share.received, share.keyframeRequests, share.send

	// The slide stops changing: one delta frame every two seconds.
	time.Sleep(frameEvery)
	before, asked, logged := received.count(webrtc.RTPCodecTypeVideo), keyframeRequests.Load(), len(svc.logs.String())
	for range frames {
		send()
		time.Sleep(frameEvery)
	}
	if got := received.count(webrtc.RTPCodecTypeVideo) - before; got != frames {
		t.Errorf("the subscriber received %d of %d slow screen frames", got, frames)
	}
	if more := keyframeRequests.Load() - asked; more != 0 {
		t.Errorf("the node asked the publisher for %d key frames during the slow screen frames, want 0", more)
	}
	if pauses := strings.Count(svc.logs.String()[logged:], "sfu.subscription.paused"); pauses != 0 {
		t.Errorf("the node paused the subscription %d times for a slow screen, want 0", pauses)
	}
}

// Muting a camera or pausing a screen share holds the publication, which is a real pause, unlike a
// quiet gap: the subscriber sees it, nothing from the hold reaches it, and resuming asks the
// publisher for one key frame and restarts the stream on it.
func TestHeldPublicationRestartsOnAKeyFrame(t *testing.T) {
	for _, source := range []string{"camera", "screen"} {
		t.Run(source, func(t *testing.T) {
			share := shareScreen(t, source)
			hold := func(paused bool) {
				share.svc.mustCall(t, "/v1/sessions/"+share.conn+"/tracks/update", protocol.UpdateTracksRequest{OperationID: op(), Scope: scopeA,
					Tracks: []protocol.Track{{Location: protocol.LocationLocal, Mid: share.mid, TrackName: slowScreenName, Paused: paused}},
				}, nil)
			}
			logged := len(share.svc.logs.String())
			hold(true)
			eventually(t, "the subscription pausing for the hold", 5*time.Second, func() bool {
				return strings.Contains(share.svc.logs.String()[logged:], "sfu.subscription.paused")
			})
			before := share.received.count(webrtc.RTPCodecTypeVideo)
			share.send()
			time.Sleep(time.Second)
			if got := share.received.count(webrtc.RTPCodecTypeVideo) - before; got != 0 {
				t.Fatalf("the subscriber received %d frames during the hold", got)
			}

			asked := share.keyframeRequests.Load()
			hold(false)
			// A resumed camera's layer counts as active again only once its packets return, so the
			// publisher keeps sending until the node asks for a key frame.
			for deadline := time.Now().Add(5 * time.Second); share.keyframeRequests.Load() == asked; {
				if time.Now().After(deadline) {
					t.Fatal("timed out waiting for a key frame request on resume")
				}
				share.send()
				time.Sleep(100 * time.Millisecond)
			}
			for range 3 { // the key frame the request asked for, then delta frames
				share.send()
				time.Sleep(100 * time.Millisecond)
			}
			eventually(t, "the resumed frames reaching the subscriber", 5*time.Second, func() bool {
				return share.received.count(webrtc.RTPCodecTypeVideo)-before >= 3
			})
			if first := share.received.snapshot(webrtc.RTPCodecTypeVideo)[before]; first.Payload[1] != 0x00 {
				t.Errorf("the first frame after the resume was a delta frame, want the key frame")
			}
			time.Sleep(time.Second)
			if more := share.keyframeRequests.Load() - asked; more != 1 {
				t.Errorf("the node asked for %d key frames after the resume, want 1", more)
			}
		})
	}
}
