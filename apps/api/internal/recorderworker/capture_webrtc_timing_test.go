package recorderworker

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"
	"github.com/q9labs/chalk/apps/api/internal/adapters/pion"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordercapture"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// webRTCTimingCoordinator answers every plan with tracks that are already
// negotiated, so a test decides when each of them starts to send.
type webRTCTimingCoordinator struct {
	captureTestCoordinator
	mu    sync.Mutex
	known map[captureplane.ProviderReference]captureplane.PulledCaptureTrack
	plan  captureplan.Plan
}

func (c *webRTCTimingCoordinator) Bootstrap(ctx context.Context, plan captureplan.Plan) (recordercapture.Snapshot, error) {
	return c.Reconcile(ctx, plan)
}

func (c *webRTCTimingCoordinator) Reconcile(_ context.Context, plan captureplan.Plan) (recordercapture.Snapshot, error) {
	c.mu.Lock()
	c.plan = plan
	c.mu.Unlock()
	return c.Snapshot()
}

func (c *webRTCTimingCoordinator) Snapshot() (recordercapture.Snapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	snapshot := recordercapture.Snapshot{PlanRevision: c.plan.Revision()}
	for _, track := range c.plan.Tracks() {
		snapshot.Tracks = append(snapshot.Tracks, c.known[track.TrackReference])
	}
	return snapshot, nil
}

// webRTCTimingAPI is captureBenchAPI with the microphone's audio level.
func webRTCTimingAPI(t *testing.T) *webrtc.API {
	t.Helper()
	engine := &webrtc.MediaEngine{}
	if err := errors.Join(engine.RegisterDefaultCodecs(), engine.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: sdp.AudioLevelURI}, webrtc.RTPCodecTypeAudio)); err != nil {
		t.Fatal(err)
	}
	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	return webrtc.NewAPI(webrtc.WithMediaEngine(engine), webrtc.WithSettingEngine(settings))
}

// startWebRTCTimingRig runs the same Recording over a real WebRTC capture
// connection. It returns one publication per track, none of them sending yet.
func startWebRTCTimingRig(t *testing.T, tracks ...captureplane.PulledCaptureTrack) (*tapTimingRig, []*tapTimingPublication) {
	t.Helper()
	now := time.Now().UTC()
	rig := &tapTimingRig{
		t: t, now: now, plans: &tapTestPlans{next: make(chan captureplan.Plan, 8)}, storage: &captureTestStorage{key: bytesOf(0x24)},
		done: make(chan error, 1), sent: map[string]int{},
	}
	coordinator := &webRTCTimingCoordinator{known: map[captureplane.ProviderReference]captureplane.PulledCaptureTrack{}}
	sender, err := webRTCTimingAPI(t).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sender.Close() })
	rig.hangUp = func() { _ = sender.Close() }
	publications := make([]*tapTimingPublication, 0, len(tracks))
	for index, track := range tracks {
		capability := webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}
		if track.Kind == captureplane.TrackKindVideo {
			capability = webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000}
		}
		local, err := webrtc.NewTrackLocalStaticRTP(capability, track.TrackReference.String(), track.OwnerReference.String())
		if err != nil {
			t.Fatal(err)
		}
		rtpSender, err := sender.AddTrack(local)
		if err != nil {
			t.Fatal(err)
		}
		coordinator.known[track.TrackReference] = track
		publications = append(publications, rig.publication(track, uint32(index+1), func(media *protocol.CaptureTapMedia) bool {
			packet := &rtp.Packet{Header: rtp.Header{Version: 2, SequenceNumber: uint16(media.ExtendedSequence), Timestamp: media.Timestamp}, Payload: media.Payload}
			if media.Flags&protocol.CaptureTapMediaHasAudioLevel != 0 {
				for _, extension := range rtpSender.GetParameters().HeaderExtensions {
					if extension.URI == sdp.AudioLevelURI && packet.SetExtension(uint8(extension.ID), []byte{media.AudioLevel}) != nil {
						return false
					}
				}
			}
			return local.WriteRTP(packet) == nil
		}))
	}
	offer, err := captureBenchGatheredOffer(sender)
	if err != nil {
		t.Fatal(err)
	}
	peer, err := pion.NewPeer(pion.Config{CaptureEpoch: 2, API: webRTCTimingAPI(t)})
	if err != nil {
		t.Fatal(err)
	}
	if err := peer.RegisterTracks(tracks); err != nil {
		t.Fatal(err)
	}
	answer, err := peer.AnswerRemoteOffer(t.Context(), captureplane.Negotiation{ID: "timing", Requirement: captureplane.NegotiationAnswerNeeded, Description: &captureplane.Description{Type: "offer", SDP: offer}})
	if err != nil {
		t.Fatal(err)
	}
	connected := make(chan struct{})
	sender.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateConnected {
			close(connected)
		}
	})
	if err := sender.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-connected:
	case <-time.After(10 * time.Second):
		t.Fatal("the capture connection did not connect")
	}
	rig.authority = captureTestPlanAtEpoch(t, 2, 1, now).Authority()
	rig.lifecycle = &captureTestLifecycle{}
	rig.attempt = capturePlanWatchAttempt(t, rig.authority, nil, &capturePionPeer{Peer: peer}, coordinator, rig.plans, rig.storage, rig.lifecycle, func() time.Time { return time.Now().UTC() }, 0, 0)
	return rig, publications
}

// The WebRTC recorder reads each track as it starts too. While it waited for a
// camera that never came, Pion's one megabyte buffer filled and dropped the
// joiner's picture without a word.
func TestWebRTCKeepsEveryPacketWhileACameraNeverComes(t *testing.T) {
	t.Parallel()
	alice := tapTimingTrack(t, "0", "alice-microphone")
	bobMicrophone := tapTimingTrack(t, "1", "bob-microphone")
	bobScreen := tapTimingTrack(t, "2", "bob-screen")
	bobCamera := tapTimingTrack(t, "3", "bob-camera")
	rig, publications := startWebRTCTimingRig(t, alice, bobMicrophone, bobScreen, bobCamera)

	rig.plan(captureplan.StopStateRunning, alice)
	rig.run()
	publications[0].start()
	time.Sleep(500 * time.Millisecond)
	rig.plan(captureplan.StopStateRunning, alice, bobMicrophone, bobScreen, bobCamera)
	publications[1].start()
	publications[2].start()
	time.Sleep(defaultCaptureInitialPlanWait + time.Second)

	for _, publication := range publications[:3] {
		publication.end()
	}
	rig.check(rig.finish(alice, bobMicrophone, bobScreen, bobCamera), alice, bobMicrophone, bobScreen)
}
