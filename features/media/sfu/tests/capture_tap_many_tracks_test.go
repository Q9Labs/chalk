package tests

import (
	"context"
	"fmt"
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

const captureTapManyTracks = 30

// TestCaptureTapAttachesThirtyLiveTracksWithChunkedStart publishes 30 real
// microphones, lets their media flow, and only then attaches the tap: the
// start of a recording in a large live Episode. Thirty production-sized
// selectors need more than one start frame, and every stream must still
// announce TrackBegin before its first media frame and end after its last.
func TestCaptureTapAttachesThirtyLiveTracksWithChunkedStart(t *testing.T) {
	dir := taptest.SocketDir(t, "sfutapmany")
	path := filepath.Join(dir, "tap.sock")
	svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) {
		cfg.CaptureTapPath = path
		cfg.MaxPublishedPerSession = captureTapManyTracks / 2
	})
	// A push carries at most 16 tracks, so two Participants publish 15 each.
	svc.grantSources(t, scopeA, scopeB)
	owners := map[string][]string{}
	for _, scope := range []protocol.Scope{scopeA, scopeB} {
		conn := svc.createSession(t, "create-tap-many-"+scope.ParticipantID, scope)
		for index := range captureTapManyTracks / 2 {
			owners[conn] = append(owners[conn], fmt.Sprintf("%08d-7a3c-4e1f-9b2d-5c6e7f8a9b0c", index))
		}
		stopMedia := publishMicrophones(t, svc, conn, scope, owners[conn])
		defer stopMedia()
	}
	time.Sleep(100 * time.Millisecond)

	client, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	selectors := make([]protocol.CaptureTapTrackSelector, 0, captureTapManyTracks)
	for conn, names := range owners {
		for _, name := range names {
			selectors = append(selectors, protocol.CaptureTapTrackSelector{Owner: conn, Track: name, Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio})
		}
	}
	start, err := protocol.EncodeCaptureTapStart(protocol.CaptureTapStart{TapID: 5, TenantID: scopeA.TenantID, EpisodeID: scopeA.EpisodeID, Tracks: selectors})
	if err != nil {
		t.Fatal(err)
	}
	if len(start) < 2 {
		t.Fatalf("30 selectors fit one start frame; the test no longer covers chunking")
	}
	if err := protocol.WriteCaptureTapFrame(client, start...); err != nil {
		t.Fatal(err)
	}

	reader := protocol.NewCaptureTapFrameReader(client)
	streams := map[uint32]string{}
	media := map[uint32]int{}
	ended := map[uint32]bool{}
	read := func(stage string) (byte, []byte) {
		t.Helper()
		_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
		frameType, payload, err := reader.Read()
		if err != nil {
			t.Fatalf("%s: read tap frame: %v (%d streams, %d with media)", stage, err, len(streams), len(media))
		}
		switch frameType {
		case protocol.CaptureTapFrameTrackBegin:
			begin, err := protocol.DecodeCaptureTapTrackBegin(payload)
			if err != nil || owners[begin.Owner] == nil {
				t.Fatalf("track begin %+v err %v", begin, err)
			}
			streams[begin.StreamID] = begin.Owner + "/" + begin.Track
		case protocol.CaptureTapFrameMedia:
			frame, err := protocol.DecodeCaptureTapMedia(payload)
			if err != nil {
				t.Fatal(err)
			}
			if streams[frame.StreamID] == "" || ended[frame.StreamID] {
				t.Fatalf("stream %d media outside TrackBegin..TrackEnd (begun %q, ended %v)", frame.StreamID, streams[frame.StreamID], ended[frame.StreamID])
			}
			media[frame.StreamID]++
		}
		return frameType, payload
	}
	for len(media) < captureTapManyTracks {
		read("attach")
	}
	if len(streams) != captureTapManyTracks {
		t.Fatalf("%d streams began, want %d", len(streams), captureTapManyTracks)
	}

	// Releasing half the tracks ends exactly those streams; the rest keep
	// flowing until the tap stops.
	released := selectors[:captureTapManyTracks/2]
	releaseFrames, err := protocol.EncodeCaptureTapRelease(protocol.CaptureTapRelease{TapID: 5, TenantID: scopeA.TenantID, EpisodeID: scopeA.EpisodeID, Tracks: released})
	if err != nil {
		t.Fatal(err)
	}
	if err := protocol.WriteCaptureTapFrame(client, releaseFrames...); err != nil {
		t.Fatal(err)
	}
	awaitEnds := func(stage string, want int, reason byte) {
		t.Helper()
		for len(ended) < want {
			if frameType, payload := read(stage); frameType == protocol.CaptureTapFrameTrackEnd {
				end, err := protocol.DecodeCaptureTapTrackEnd(payload)
				if err != nil || streams[end.StreamID] == "" || ended[end.StreamID] || end.Reason != reason {
					t.Fatalf("%s: track end %+v err %v", stage, end, err)
				}
				ended[end.StreamID] = true
			}
		}
	}
	awaitEnds("release", len(released), protocol.CaptureTapTrackEndReleased)
	for stream := range ended {
		if !releasedTrack(released, streams[stream]) {
			t.Fatalf("release ended stream %d of kept track %q", stream, streams[stream])
		}
	}

	stop, err := protocol.EncodeCaptureTapStop(protocol.CaptureTapStop{TapID: 5})
	if err != nil {
		t.Fatal(err)
	}
	if err := protocol.WriteCaptureTapFrame(client, stop); err != nil {
		t.Fatal(err)
	}
	awaitEnds("stop", captureTapManyTracks, protocol.CaptureTapTrackEndTapStopped)
}

func releasedTrack(released []protocol.CaptureTapTrackSelector, key string) bool {
	for _, selector := range released {
		if selector.Owner+"/"+selector.Track == key {
			return true
		}
	}
	return false
}

// publishMicrophones publishes one Opus track per name from one peer and
// sends a packet on each every 20 ms until the returned stop runs.
func publishMicrophones(t *testing.T, svc *service, conn string, scope protocol.Scope, names []string) func() {
	t.Helper()
	publisher := newPeer(t)
	tracks := make([]*webrtc.TrackLocalStaticRTP, 0, len(names))
	for _, name := range names {
		track, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, name, scope.ParticipantID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := publisher.pc.AddTrack(track); err != nil {
			t.Fatal(err)
		}
		tracks = append(tracks, track)
	}
	offer, err := publisher.pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	pushOffer := publisher.complete(t, offer)
	wired := make([]protocol.Track, 0, len(tracks))
	for index, track := range tracks {
		wired = append(wired, protocol.Track{Location: protocol.LocationLocal, Mid: publisher.mid(t, track), TrackName: names[index], Source: "microphone"})
	}
	var pushed protocol.TracksResponse
	svc.mustCall(t, "/v1/sessions/"+conn+"/tracks", protocol.TracksRequest{OperationID: op(), Scope: scope, SessionDescription: &pushOffer, Tracks: wired}, &pushed)
	if pushed.SessionDescription == nil || len(pushed.TrackErrors) != 0 {
		t.Fatalf("push response: %+v", pushed)
	}
	if err := publisher.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: pushed.SessionDescription.SDP}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		for index := 0; ; index++ {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
			for _, track := range tracks {
				packet := &rtp.Packet{Header: rtp.Header{Version: 2, PayloadType: 111, SequenceNumber: uint16(firstSequence + index), Timestamp: uint32(index * 960), Marker: true}, Payload: payloadFor('a', index)}
				_ = track.WriteRTP(packet)
			}
		}
	}()
	return func() { cancel(); <-done }
}
