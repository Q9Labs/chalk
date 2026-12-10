package recorderworker

import (
	"fmt"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// TestLocalTapPeerCapturesThirtyTwoTracksThroughChunkedStarts selects 32
// production-sized tracks, more than one start frame holds, and proves each
// one is announced, bound and carries media; then releases half of them.
func TestLocalTapPeerCapturesThirtyTwoTracksThroughChunkedStarts(t *testing.T) {
	sfu := startTapTestSFU(t)
	peer, err := NewLocalTapPeer(LocalTapPeerConfig{SocketPath: sfu.path, TapID: captureTapID, TenantID: "22222222-2222-4222-8222-222222222222", EpisodeID: "44444444-4444-4444-8444-444444444444", Epoch: 1})
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	tracks := make([]captureplane.PulledCaptureTrack, 0, 32)
	for index := range 32 {
		tracks = append(tracks, captureplane.PulledCaptureTrack{
			CaptureTrack: captureplane.CaptureTrack{
				OwnerReference: captureplane.ProviderReference(fmt.Sprintf("f6864ed8.3d016a53e101f3bcbcea%04d", index/2)), TrackReference: captureplane.ProviderReference(fmt.Sprintf("%08d-7a3c-4e1f-9b2d-5c6e7f8a9b0c", index)),
				Source: captureplane.TrackSourceMicrophone, Kind: captureplane.TrackKindAudio, RequestedLayer: captureplane.TrackLayerAuto,
			},
			MID: captureplane.ProviderReference(fmt.Sprintf("tap-%d", index)),
		})
	}
	if err := peer.RegisterTracks(tracks); err != nil {
		t.Fatal(err)
	}
	for _, pulled := range tracks {
		track, err := peer.WaitForTrack(t.Context(), pulled.MID)
		if err != nil {
			t.Fatalf("track %s: %v", pulled.MID, err)
		}
		_ = track.SetReadDeadline(time.Now().Add(2 * time.Second))
		packet, _, err := track.ReadRTP()
		if err != nil {
			t.Fatalf("track %s carried no media: %v", pulled.MID, err)
		}
		if level, ok := capturePacketAudioLevel(track, packet); !ok || level != 30 {
			t.Fatalf("track %s level %d present %t", pulled.MID, level, ok)
		}
		releaseCaptureRTP(track, packet)
	}
	if err := peer.RegisterTracks(tracks[:16]); err != nil {
		t.Fatal(err)
	}
	waitTapTest(t, nil, "16 tracks released", func() bool { _, released, _ := sfu.record(); return len(released) == 16 })
	if started, _, _ := sfu.record(); len(started) != 32 {
		t.Fatalf("SFU started %d tracks, want 32", len(started))
	}
}
