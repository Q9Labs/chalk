package tests

import (
	"net"
	"path/filepath"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
	"github.com/q9labs/chalk/features/media/sfu/protocol/taptest"
)

// A browser detaches a muted microphone's track, and its RTP clock stands still
// until the unmute. The tap must hand the recorder timestamps that kept running,
// or everything said after the mute plays that much too early.
func TestCaptureTapKeepsTheClockRunningThroughAMute(t *testing.T) {
	const mute = 2 * time.Second
	path := filepath.Join(taptest.SocketDir(t, "sfutapmute"), "tap.sock")
	svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) { cfg.CaptureTapPath = path })
	svc.grantSources(t, scopeA)
	publisher := &cameraPublisher{svc: svc, peer: newPeer(t), conn: svc.createSession(t, "create-tap-mute", scopeA)}

	tap := func(tapID uint32) *net.UnixConn {
		client, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = client.Close() })
		start, err := protocol.EncodeCaptureTapStart(protocol.CaptureTapStart{TapID: tapID, TenantID: scopeA.TenantID, EpisodeID: scopeA.EpisodeID, Tracks: []protocol.CaptureTapTrackSelector{
			{Owner: publisher.conn, Track: audioName, Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio, Layer: protocol.CaptureTapLayerAuto},
		}})
		if err != nil {
			t.Fatal(err)
		}
		if err := protocol.WriteCaptureTapFrame(client, start...); err != nil {
			t.Fatal(err)
		}
		return client
	}
	client := tap(78)
	mid, _ := publisher.publish(t, audioName, "microphone")
	track := publisher.peer.pc.GetSenders()[0].Track().(*webrtc.TrackLocalStaticRTP)

	sent := 0
	speak := func(packets int) {
		for range packets {
			packet := &rtp.Packet{Header: rtp.Header{Version: 2, PayloadType: 111, SequenceNumber: uint16(firstSequence + sent), Timestamp: uint32(sent * 960)}, Payload: payloadFor('a', sent)}
			if err := track.WriteRTP(packet); err != nil {
				t.Fatal(err)
			}
			sent++
			time.Sleep(20 * time.Millisecond)
		}
	}
	// next returns the newest packet and the number of packets that arrive until the tap has been quiet for 300 ms.
	next := func(client *net.UnixConn) (last protocol.CaptureTapMedia, packets int) {
		reader := protocol.NewCaptureTapFrameReader(client)
		for {
			_ = client.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
			frameType, payload, err := reader.Read()
			if err != nil {
				return last, packets
			}
			if frameType != protocol.CaptureTapFrameMedia {
				continue
			}
			if last, err = protocol.DecodeCaptureTapMedia(payload); err != nil {
				t.Fatal(err)
			}
			last.Payload = nil
			packets++
		}
	}

	speak(50)
	before, _ := next(client)
	publisher.hold(t, mid, audioName, true)
	// A recorder that is replaced during the mute asks for the track again.
	replacement := tap(79)
	time.Sleep(mute)
	publisher.hold(t, mid, audioName, false)
	speak(20)
	after, _ := next(client)
	if _, packets := next(replacement); packets < 19 {
		t.Errorf("the recorder that came during the mute got %d of 20 packets after it", packets)
	}

	if before.ArrivalUnixNano == 0 || after.ArrivalUnixNano <= before.ArrivalUnixNano {
		t.Fatalf("the tap carried no sound around the mute: before %+v, after %+v", before, after)
	}
	wall := time.Duration(after.ArrivalUnixNano - before.ArrivalUnixNano)
	media := time.Duration(after.Timestamp-before.Timestamp) * time.Second / 48000
	if off := media - wall; off.Abs() > 100*time.Millisecond {
		t.Fatalf("across a %v mute the media clock moved %v while the wall moved %v: sound after it plays %v off", mute, media, wall, off)
	}
	if after.SSRC != before.SSRC || after.ExtendedSequence <= before.ExtendedSequence {
		t.Fatalf("the stream did not continue: before %+v, after %+v", before, after)
	}
}
