package tests

import (
	"context"
	"net"
	"path/filepath"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
	"github.com/q9labs/chalk/features/media/sfu/protocol/taptest"
)

// captureTapTestAudioLevel is an RFC 6464 byte: voice flag set, 23 -dBov.
const captureTapTestAudioLevel byte = 0x80 | 23

// TestCaptureTapCarriesMicrophoneAudioLevel publishes a real microphone that
// negotiates the RFC 6464 extension and proves the tap media frame carries the
// exact byte the publisher stamped. The recorder side rebuilds that byte into a
// recording_bundle.v3 packet (see recorderworker's local tap audio-level test).
func TestCaptureTapCarriesMicrophoneAudioLevel(t *testing.T) {
	dir := taptest.SocketDir(t, "sfutaplevel")
	path := filepath.Join(dir, "tap.sock")
	svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) { cfg.CaptureTapPath = path })
	svc.grantSources(t, scopeA)
	publisherConn := svc.createSession(t, "create-tap-level-publisher", scopeA)

	client, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	start, err := protocol.EncodeCaptureTapStart(protocol.CaptureTapStart{TapID: 91, TenantID: scopeA.TenantID, EpisodeID: scopeA.EpisodeID, Tracks: []protocol.CaptureTapTrackSelector{
		{Owner: publisherConn, Track: audioName, Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio, Layer: protocol.CaptureTapLayerAuto},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if err := protocol.WriteCaptureTapFrame(client, start...); err != nil {
		t.Fatal(err)
	}
	stop := publishLevelledMicrophone(t, svc, publisherConn, func(int) byte { return captureTapTestAudioLevel })
	defer stop()

	reader := protocol.NewCaptureTapFrameReader(client)
	for {
		_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
		frameType, payload, err := reader.Read()
		if err != nil {
			t.Fatalf("read tap frame: %v", err)
		}
		if frameType != protocol.CaptureTapFrameMedia {
			continue
		}
		media, err := protocol.DecodeCaptureTapMedia(payload)
		if err != nil {
			t.Fatal(err)
		}
		if media.Flags&protocol.CaptureTapMediaHasAudioLevel == 0 || media.AudioLevel != captureTapTestAudioLevel {
			t.Fatalf("tap media lost the RFC 6464 byte: flags=%08b level=%d", media.Flags, media.AudioLevel)
		}
		return
	}
}

// publishLevelledMicrophone publishes one Opus track whose packets carry the
// negotiated RFC 6464 extension, as browsers do. level gives the byte of each packet.
func publishLevelledMicrophone(t *testing.T, svc *service, conn string, level func(index int) byte) func() {
	t.Helper()
	engine := &webrtc.MediaEngine{}
	if err := engine.RegisterDefaultCodecs(); err != nil {
		t.Fatal(err)
	}
	if err := engine.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: sdp.AudioLevelURI}, webrtc.RTPCodecTypeAudio); err != nil {
		t.Fatal(err)
	}
	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	pc, err := webrtc.NewAPI(webrtc.WithMediaEngine(engine), webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	publisher := &peer{pc: pc}
	audio, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "mic", scopeA.ParticipantID)
	if err != nil {
		t.Fatal(err)
	}
	sender, err := pc.AddTrack(audio)
	if err != nil {
		t.Fatal(err)
	}
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	pushOffer := publisher.complete(t, offer)
	var pushed protocol.TracksResponse
	svc.mustCall(t, "/v1/sessions/"+conn+"/tracks", protocol.TracksRequest{OperationID: op(), Scope: scopeA, SessionDescription: &pushOffer,
		Tracks: []protocol.Track{{Location: protocol.LocationLocal, Mid: publisher.mid(t, audio), TrackName: audioName, Source: "microphone"}},
	}, &pushed)
	if pushed.SessionDescription == nil || len(pushed.TrackErrors) != 0 {
		t.Fatalf("push response: %+v", pushed)
	}
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: pushed.SessionDescription.SDP}); err != nil {
		t.Fatal(err)
	}
	levelID := 0
	for _, extension := range sender.GetParameters().HeaderExtensions {
		if extension.URI == sdp.AudioLevelURI {
			levelID = extension.ID
		}
	}
	if levelID == 0 {
		t.Fatal("SFU answer did not negotiate the RFC 6464 audio level extension")
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(10 * time.Millisecond)
		defer ticker.Stop()
		for index := 0; ; index++ {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
			packet := &rtp.Packet{
				Header:  rtp.Header{Version: 2, PayloadType: 111, SequenceNumber: uint16(firstSequence + index), Timestamp: uint32(index * 960), Marker: true},
				Payload: payloadFor('a', index),
			}
			if err := packet.Header.SetExtensionWithProfile(uint8(levelID), []byte{level(index)}, rtp.ExtensionProfileOneByte); err != nil {
				return
			}
			if err := audio.WriteRTP(packet); err != nil {
				return
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}
