package protocol

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

// captureTapLargeEpisode names tracks the way production does: a 36-byte
// session ID owner and a 36-byte track name, so 18 tracks already overflowed
// the one-frame start.
func captureTapLargeEpisode(tracks int) CaptureTapStart {
	start := CaptureTapStart{TapID: 3, TenantID: strings.Repeat("t", 36), EpisodeID: strings.Repeat("e", 36)}
	for index := range tracks {
		start.Tracks = append(start.Tracks, CaptureTapTrackSelector{
			Owner: fmt.Sprintf("%08d-0000-4000-8000-000000000000", index/2), Track: fmt.Sprintf("%08d-1111-4111-8111-111111111111", index),
			Source: CaptureTapSourceMicrophone, Kind: CaptureTapKindAudio, Layer: CaptureTapLayerAuto,
		})
	}
	return start
}

func TestCaptureTapStartChunksLargeEpisodesWithinTheFrameLimit(t *testing.T) {
	for _, count := range []int{1, 18, 19, 30, 64, captureTapMaxTracks} {
		start := captureTapLargeEpisode(count)
		frames, err := EncodeCaptureTapStart(start)
		if err != nil {
			t.Fatalf("%d tracks: %v", count, err)
		}
		var decoded []CaptureTapTrackSelector
		for _, frame := range frames {
			if len(frame) > CaptureTapMaxFrameBytes {
				t.Fatalf("%d tracks: frame of %d bytes exceeds %d", count, len(frame), CaptureTapMaxFrameBytes)
			}
			frameType, payload, err := readOneCaptureTapFrame(frame)
			if err != nil || frameType != CaptureTapFrameStart {
				t.Fatalf("%d tracks: type %d err %v", count, frameType, err)
			}
			chunk, err := DecodeCaptureTapStart(payload)
			if err != nil {
				t.Fatalf("%d tracks: %v", count, err)
			}
			if chunk.TapID != start.TapID || chunk.TenantID != start.TenantID || chunk.EpisodeID != start.EpisodeID {
				t.Fatalf("%d tracks: chunk header %+v", count, chunk)
			}
			decoded = append(decoded, chunk.Tracks...)
		}
		if len(decoded) != count {
			t.Fatalf("%d tracks decoded as %d", count, len(decoded))
		}
		for index := range decoded {
			if decoded[index] != start.Tracks[index] {
				t.Fatalf("%d tracks: track %d is %+v, want %+v", count, index, decoded[index], start.Tracks[index])
			}
		}
		if count >= 30 && len(frames) < 2 {
			t.Fatalf("%d tracks fit one frame; the test no longer covers chunking", count)
		}
	}
}

func TestCaptureTapReleaseRoundTripsAndRejectsUnframeableSelectors(t *testing.T) {
	release := CaptureTapRelease(captureTapLargeEpisode(40))
	frames, err := EncodeCaptureTapRelease(release)
	if err != nil || len(frames) < 2 {
		t.Fatalf("frames %d err %v", len(frames), err)
	}
	frameType, payload, err := readOneCaptureTapFrame(frames[1])
	if err != nil || frameType != CaptureTapFrameRelease {
		t.Fatalf("type %d err %v", frameType, err)
	}
	if decoded, err := DecodeCaptureTapRelease(payload); err != nil || decoded.TapID != release.TapID || len(decoded.Tracks) == 0 {
		t.Fatalf("decoded %+v err %v", decoded, err)
	}

	huge := CaptureTapStart{TapID: 1, TenantID: strings.Repeat("t", captureTapMaxText), EpisodeID: strings.Repeat("e", captureTapMaxText), Tracks: []CaptureTapTrackSelector{{
		Owner: strings.Repeat("o", captureTapMaxText), Track: strings.Repeat("k", captureTapMaxText), Source: CaptureTapSourceCamera, Kind: CaptureTapKindVideo,
	}}}
	if _, err := EncodeCaptureTapStart(huge); !errors.Is(err, ErrCaptureTapFrameTooLarge) {
		t.Fatalf("unframeable selector error %v", err)
	}
}
