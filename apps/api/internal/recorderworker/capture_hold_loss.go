package recorderworker

import (
	"slices"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingdecode"
)

// When the worker's room runs out, a hold loses video first: from captureRoom.video on it takes none, and from
// captureRoom.sound on it gives up what it has. Sound is lost only once no capture holds video.

// droppedMedia is what a track has lost since the last packet the hold took from it.
type droppedMedia struct {
	packets uint32
	asked   time.Time // when a keyframe was last requested
}

// admits says whether the hold takes a packet. Every capture sees the same room, and each fills it as fast as its media
// arrives, so they all ride out the same time. A video track that lost packets comes back with a keyframe, because the
// pictures before one would refer to pictures the recording does not have. The readers ask for a keyframe only after a
// loss they see, and they saw none. It comes back only once a quarter of the room for video is free, or it would come
// and go with every piece saved.
func (h *captureHold) admits(event captureRuntimeEvent, requestKeyFrame func(captureplane.ProviderReference) error) bool {
	used := h.worker.bytes.Load()
	if event.track.CaptureTrack().Kind != captureplane.TrackKindVideo {
		return used < h.worker.limit
	}
	lost := h.dropped[event.track]
	if lost == nil {
		return used < h.worker.video
	}
	if used >= h.worker.video/4*3 {
		return false
	}
	if recordingdecode.StartsKeyFrame(event.track.Codec(), event.packet.Payload) {
		return true
	}
	if event.at.Sub(lost.asked) >= captureKeyFrameRequestSpacing {
		lost.asked = event.at
		// The last packets of a track that has ended cannot ask, and must not end the capture. For any other track the
		// next request follows in a second, and a peer that is gone fails its readers too.
		_ = requestKeyFrame(captureplane.ProviderReference(event.mid))
	}
	return false
}

func (h *captureHold) lose(track CaptureMediaTrack, packets uint32) {
	if h.dropped[track] == nil {
		h.dropped[track] = &droppedMedia{}
	}
	h.dropped[track].packets += packets
}

// giveUpVideo drops the newest video the capture holds, so that each track's gap only starts earlier.
func (h *captureHold) giveUpVideo(bytes int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.waiting, bytes = h.withoutNewestVideo(h.waiting, bytes)
	for i := len(h.confirmed) - 1; i >= 0; i-- {
		h.confirmed[i].media, bytes = h.withoutNewestVideo(h.confirmed[i].media, bytes)
	}
}

// withoutNewestVideo drops the last video of held until bytes are free, and returns the rest and what is still to free.
func (h *captureHold) withoutNewestVideo(held []heldMedia, bytes int64) ([]heldMedia, int64) {
	first := len(held)
	for videos := h.videos; first > 0 && videos > 0 && bytes > 0; {
		first--
		if held[first].video() {
			bytes -= held[first].bytes()
			videos--
		}
	}
	rest := slices.DeleteFunc(held[first:], func(media heldMedia) bool {
		if !media.video() {
			return false
		}
		h.lose(media.track, media.dropped+1)
		h.forget(media)
		return true
	})
	return held[:first+len(rest)], bytes
}
