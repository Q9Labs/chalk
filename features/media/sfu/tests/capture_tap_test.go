package tests

import (
	"bytes"
	"net"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/rtcp"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
	"github.com/q9labs/chalk/features/media/sfu/protocol/taptest"
)

func countPictureLossIndications(sender *webrtc.RTPSender) *atomic.Int64 {
	count := &atomic.Int64{}
	go func() {
		for {
			packets, _, err := sender.ReadRTCP()
			if err != nil {
				return
			}
			for _, packet := range packets {
				if _, ok := packet.(*rtcp.PictureLossIndication); ok {
					count.Add(1)
				}
			}
		}
	}()
	return count
}

// TestCaptureTapCarriesDecryptedMediaAndControl uses real Pion publishers and
// the real SFU service. The tap must carry the ingress payloads byte-for-byte:
// no SRTP, no WebRTC translation, and no capture subscription.
func TestCaptureTapCarriesDecryptedMediaAndControl(t *testing.T) {
	dir := taptest.SocketDir(t, "sfulocaltap")
	path := filepath.Join(dir, "tap.sock")
	svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) { cfg.CaptureTapPath = path })
	svc.grantSources(t, scopeA)
	publisherConn := svc.createSession(t, "create-tap-publisher", scopeA)

	client, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	started := time.Now()
	start, err := protocol.EncodeCaptureTapStart(protocol.CaptureTapStart{TapID: 77, TenantID: scopeA.TenantID, EpisodeID: scopeA.EpisodeID, Tracks: []protocol.CaptureTapTrackSelector{
		{Owner: publisherConn, Track: audioName, Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio, Layer: protocol.CaptureTapLayerAuto},
		{Owner: publisherConn, Track: videoName, Source: protocol.CaptureTapSourceCamera, Kind: protocol.CaptureTapKindVideo, Layer: protocol.CaptureTapLayerHigh},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if err := protocol.WriteCaptureTapFrame(client, start...); err != nil {
		t.Fatal(err)
	}

	publication := publishKnownMedia(t, svc, publisherConn, scopeA)
	var videoSender *webrtc.RTPSender
	for _, sender := range publication.peer.pc.GetSenders() {
		if sender.Track() == publication.video {
			videoSender = sender
			break
		}
	}
	if videoSender == nil {
		t.Fatal("video sender missing")
	}
	pliCount := countPictureLossIndications(videoSender)

	reader := protocol.NewCaptureTapFrameReader(client)
	begins := map[uint32]protocol.CaptureTapTrackBegin{}
	seenAudio, seenVideo := false, false
	var videoStream uint32
	var firstMediaAt time.Time
	for !(seenAudio && seenVideo) {
		_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
		frameType, payload, err := reader.Read()
		if err != nil {
			t.Fatalf("read tap frame: %v", err)
		}
		switch frameType {
		case protocol.CaptureTapFrameTrackBegin:
			begin, err := protocol.DecodeCaptureTapTrackBegin(payload)
			if err != nil {
				t.Fatal(err)
			}
			if begin.TapID != 77 || begin.Owner != publisherConn {
				t.Fatalf("unexpected track begin %+v", begin)
			}
			begins[begin.StreamID] = begin
			if begin.Kind == protocol.CaptureTapKindVideo {
				videoStream = begin.StreamID
			}
		case protocol.CaptureTapFrameMedia:
			media, err := protocol.DecodeCaptureTapMedia(payload)
			if err != nil {
				t.Fatal(err)
			}
			begin, ok := begins[media.StreamID]
			if !ok {
				t.Fatalf("media before track begin on stream %d", media.StreamID)
			}
			if firstMediaAt.IsZero() {
				firstMediaAt = time.Now()
			}
			if media.ArrivalUnixNano == 0 || media.Flags&protocol.CaptureTapMediaMarker == 0 {
				t.Fatalf("media metadata missing: %+v", media)
			}
			if len(media.Payload) != len(payloadFor('a', 0)) {
				t.Fatalf("payload length %d", len(media.Payload))
			}
			index := int(media.Payload[2])<<8 | int(media.Payload[3])
			kind := byte('a')
			if begin.Kind == protocol.CaptureTapKindVideo {
				kind = 'v'
			}
			if !bytes.Equal(media.Payload, payloadFor(kind, index)) {
				t.Fatalf("%c payload %v is not the decrypted ingress payload", kind, media.Payload)
			}
			if uint16(media.ExtendedSequence) != uint16(firstSequence+index) {
				t.Fatalf("%c extended sequence %x does not end in RTP sequence %d", kind, media.ExtendedSequence, firstSequence+index)
			}
			if begin.Kind == protocol.CaptureTapKindAudio {
				seenAudio = true
			} else {
				seenVideo = true
			}
		}
	}
	if firstMediaAt.IsZero() {
		t.Fatal("no tap media")
	}
	if latency := time.Since(started); latency > 5*time.Second {
		t.Fatalf("tap startup latency %s", latency)
	} else {
		t.Logf("tap startup to first media: %s", firstMediaAt.Sub(started))
	}
	if videoStream == 0 {
		t.Fatal("no video stream begin")
	}
	if sessions := svc.sessions(t); sessions != 1 {
		t.Fatalf("%d sessions while the tap records one publisher, want only the publisher's", sessions)
	}

	// Binding asks for one PLI immediately. After the forwarding path's rate limit
	// expires, the compact keyframe control frame must cause a second one.
	eventually(t, "initial tap keyframe request", 5*time.Second, func() bool { return pliCount.Load() >= 1 })
	time.Sleep(600 * time.Millisecond)
	keyframe, err := protocol.EncodeCaptureTapKeyframeRequest(protocol.CaptureTapKeyframeRequest{TapID: 77, StreamID: videoStream})
	if err != nil {
		t.Fatal(err)
	}
	if err := protocol.WriteCaptureTapFrame(client, keyframe); err != nil {
		t.Fatal(err)
	}
	eventually(t, "tap keyframe control", 5*time.Second, func() bool { return pliCount.Load() >= 2 })

	stop, err := protocol.EncodeCaptureTapStop(protocol.CaptureTapStop{TapID: 77})
	if err != nil {
		t.Fatal(err)
	}
	if err := protocol.WriteCaptureTapFrame(client, stop); err != nil {
		t.Fatal(err)
	}
	ends := 0
	for ends < 2 {
		_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
		frameType, payload, err := reader.Read()
		if err != nil {
			t.Fatalf("read track end: %v", err)
		}
		if frameType != protocol.CaptureTapFrameTrackEnd {
			continue
		}
		end, err := protocol.DecodeCaptureTapTrackEnd(payload)
		if err != nil {
			t.Fatal(err)
		}
		if end.TapID == 77 && end.Reason == protocol.CaptureTapTrackEndTapStopped {
			ends++
		}
	}

	// A recording that starts while its publisher is already live must not pay a
	// WebRTC negotiation. The next media packet plus one 20 ms micro-batch is the
	// expected cost, well inside the 100 ms budget.
	restart, err := protocol.EncodeCaptureTapStart(protocol.CaptureTapStart{TapID: 78, TenantID: scopeA.TenantID, EpisodeID: scopeA.EpisodeID, Tracks: []protocol.CaptureTapTrackSelector{
		{Owner: publisherConn, Track: audioName, Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio, Layer: protocol.CaptureTapLayerAuto},
		{Owner: publisherConn, Track: videoName, Source: protocol.CaptureTapSourceCamera, Kind: protocol.CaptureTapKindVideo, Layer: protocol.CaptureTapLayerHigh},
	}})
	if err != nil {
		t.Fatal(err)
	}
	restartStarted := time.Now()
	if err := protocol.WriteCaptureTapFrame(client, restart...); err != nil {
		t.Fatal(err)
	}
	restartDeadline := time.Now().Add(2 * time.Second)
	for {
		if time.Now().After(restartDeadline) {
			t.Fatal("no media after tap restart")
		}
		_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
		frameType, payload, err := reader.Read()
		if err != nil {
			t.Fatalf("read after restart: %v", err)
		}
		if frameType != protocol.CaptureTapFrameMedia {
			continue
		}
		media, err := protocol.DecodeCaptureTapMedia(payload)
		if err != nil {
			t.Fatal(err)
		}
		if media.TapID != 78 {
			continue
		}
		latency := time.Since(restartStarted)
		t.Logf("tap restart to first media: %s", latency)
		if latency >= 100*time.Millisecond {
			t.Fatalf("tap restart latency %s", latency)
		}
		break
	}
	publication.stop()
}
