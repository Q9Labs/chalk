package recorderworker

import (
	"slices"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingdecode"
)

// When the worker's room runs out, the captures lose video first: from captureRoom.video on they take none, and once the
// room is full they give up what they hold for sound. Sound is lost only when none of them holds video any more.

// droppedMedia is what a track has lost since the last packet the hold took from it.
type droppedMedia struct {
	packets    uint32
	asked      time.Time // when a keyframe was last requested
	unanswered int       // requests since the track's last packet
}

// captureUnansweredRequests is how many requests for a keyframe a track gets that sends nothing. It is a shared screen
// that does not change, which answers the first one, or a track that has ended.
const captureUnansweredRequests = 3

// reserve takes bytes of the room unless they would fill it past line.
func (r *captureRoom) reserve(bytes, line int64) bool {
	for {
		used := r.bytes.Load()
		if used+bytes > line {
			return false
		}
		if r.bytes.CompareAndSwap(used, used+bytes) {
			return true
		}
	}
}

// reserveForSound takes room for sound, and gets it from held video when the room is full. It fails only once there is
// no video left. The caller must not have a hold locked.
func (r *captureRoom) reserveForSound(bytes int64) bool {
	for !r.reserve(bytes, r.limit) {
		if !r.giveUpVideo() {
			return false
		}
	}
	return true
}

// reserveForVideo takes room for a packet of video. Every capture sees the same room, and each fills it as fast as its
// media arrives, so they all ride out the same time. A track that lost packets comes back with a keyframe, because the
// pictures before one would refer to pictures the recording does not have.
func (r *captureRoom) reserveForVideo(media heldMedia, lost *droppedMedia) bool {
	if lost != nil {
		lost.unanswered = 0
		if !r.takesVideoBack() || !recordingdecode.StartsKeyFrame(media.track.Codec(), media.payload) {
			return false
		}
	}
	return r.reserve(media.bytes(), r.video)
}

// giveUpVideo frees a part of the room at the capture that holds the most video, and says whether there was any.
func (r *captureRoom) giveUpVideo() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	var fullest *captureHold
	most := 0
	for hold := range r.holds {
		if videos := hold.heldVideos(); videos > most {
			fullest, most = hold, videos
		}
	}
	if fullest == nil {
		return false
	}
	fullest.giveUpVideo(r.limit / 100 * captureVideoGivenUpPercent)
	return true
}

func (h *captureHold) heldVideos() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.videos
}

// takesVideoBack says whether there is room for tracks that lost video. It takes a quarter of the room for video, or they
// would come and go with every piece saved.
func (r *captureRoom) takesVideoBack() bool { return r.bytes.Load() < r.video/4*3 }

// wantedKeyFrames returns the MIDs whose video could come back now. The readers ask for a keyframe only after a loss they
// see, and they did not see this one.
func (h *captureHold) wantedKeyFrames(now time.Time) (mids []captureplane.ProviderReference) {
	if !h.worker.takesVideoBack() {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for track, lost := range h.dropped {
		identity := track.CaptureTrack()
		if identity.Kind != captureplane.TrackKindVideo || lost.unanswered >= captureUnansweredRequests || now.Sub(lost.asked) < captureKeyFrameRequestSpacing {
			continue
		}
		lost.asked = now
		lost.unanswered++
		mids = append(mids, identity.MID)
	}
	return mids
}

// lose counts media as dropped, with what was dropped just before it.
func (h *captureHold) lose(media heldMedia) {
	if h.dropped[media.track] == nil {
		h.dropped[media.track] = &droppedMedia{}
	}
	h.dropped[media.track].packets += media.dropped + 1
	h.countLoss(media)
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
		h.lose(media)
		h.forget(media)
		return true
	})
	return held[:first+len(rest)], bytes
}
