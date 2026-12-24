package recorderworker

import (
	"context"
	"math"
	"runtime/debug"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// captureRoom bounds the media that all captures of one worker keep in memory while the API does not answer. It belongs
// to the worker and not to a capture, because the captures share its container whatever the slot count.
type captureRoom struct {
	bytes atomic.Int64
	limit int64
	video int64 // up to here there is room for video too

	mu    sync.Mutex
	holds map[*captureHold]struct{} // of the captures that run
}

// Measured with twelve captures of an evening at twice its size (36 microphones, 20 cameras and 12 shared screens,
// 4.1 MB/s) in 384 MB with GOMEMLIMIT 320 MiB, which make a room of 96 MB. A stop of the API of 10 seconds costs nothing,
// and neither do 18 stops of 5 seconds with 5 between them. One of 60 seconds costs no sound;
// the pictures stop 9 to 14 seconds after its start and are back 4 seconds after its end. The container peaks at 322 MB,
// under the 345 MB from which the kernel slows it down.
const (
	// captureRoomPercent is the part of the worker's memory limit (GOMEMLIMIT) that held media may take.
	captureRoomPercent = 30
	// captureVideoPercent is the part of the room up to which video is taken. When the API stops, the captures already
	// hold the 3 to 6 seconds it has not confirmed yet, so 10 seconds more need up to 83 MB.
	captureVideoPercent = 90
	// captureVideoGivenUpPercent is the part of the room that becomes free when a capture gives up video.
	captureVideoGivenUpPercent = 1
)

func newCaptureRoom() *captureRoom {
	limit := debug.SetMemoryLimit(-1)
	if limit == math.MaxInt64 {
		limit = 320 << 20 // none is set, as in a test: that of the usual node
	}
	return sizedCaptureRoom(limit / 100 * captureRoomPercent)
}

func sizedCaptureRoom(limit int64) *captureRoom {
	return &captureRoom{limit: limit, video: limit / 100 * captureVideoPercent, holds: make(map[*captureHold]struct{})}
}

// captureHold counts the media a capture has received and not yet written into a bundle. Such media waits in two places:
// for the API to confirm that it was allowed, then for the writer to save the pieces before it.
type captureHold struct {
	worker *captureRoom
	bytes  atomic.Int64
	failed chan captureRuntimeEvent // readers' failures, which wait for no confirmation

	mu        sync.Mutex
	waiting   []heldMedia  // for the API to confirm
	confirmed []*heldBatch // for the writer to begin
	videos    int          // packets of video in both
	dropped   map[CaptureMediaTrack]*droppedMedia
	unlogged  map[CaptureMediaTrack]*roomLoss
}

func newCaptureHold(worker *captureRoom) *captureHold {
	if worker == nil {
		worker = newCaptureRoom()
	}
	hold := &captureHold{worker: worker, failed: make(chan captureRuntimeEvent, 256), dropped: make(map[CaptureMediaTrack]*droppedMedia), unlogged: make(map[CaptureMediaTrack]*roomLoss)}
	worker.mu.Lock()
	defer worker.mu.Unlock()
	worker.holds[hold] = struct{}{}
	return hold
}

func (h *captureHold) add(bytes int64) {
	h.bytes.Add(bytes)
	h.worker.bytes.Add(bytes)
}

// close drops the media that nothing confirmed and gives the worker its room back.
func (h *captureHold) close() {
	h.worker.mu.Lock()
	delete(h.worker.holds, h)
	h.worker.mu.Unlock()
	h.take(func(heldMedia) captureRuling { return captureDrop })
	h.worker.bytes.Add(-h.bytes.Swap(0))
	h.logLosses()
}

// receive keeps the readers' media in the order it came. It never makes a reader wait: what finds no room is dropped
// here, and sound finds none only once no capture of the worker holds video.
func (h *captureHold) receive(ctx context.Context, readers <-chan captureRuntimeEvent, requestKeyFrame func(captureplane.ProviderReference) error) {
	lostPictures := time.NewTicker(captureKeyFrameRequestSpacing / 4)
	defer lostPictures.Stop()
	for {
		var event captureRuntimeEvent
		select {
		case event = <-readers:
		case now := <-lostPictures.C:
			for _, mid := range h.wantedKeyFrames(now) {
				// The next request follows in a second, and a peer that is gone fails its readers too.
				_ = requestKeyFrame(mid)
			}
			continue
		case <-ctx.Done():
			return
		}
		if event.err != nil {
			_ = sendCaptureRuntimeEvent(ctx, h.failed, event)
			continue
		}
		h.keep(event)
		releaseCaptureRTP(event.track, event.packet)
	}
}

// keep takes the media of event when there is room for it.
func (h *captureHold) keep(event captureRuntimeEvent) {
	media := holdMedia(event)
	// Room for sound may come from another hold, so this one is not locked yet.
	room := media.video() || h.worker.reserveForSound(media.bytes())
	h.mu.Lock()
	defer h.mu.Unlock()
	lost := h.dropped[media.track]
	if media.video() {
		room = h.worker.reserveForVideo(media, lost)
	}
	switch {
	case media.report != nil:
		if !room {
			return // only the track's clock is refined later
		}
	case !room:
		h.lose(media)
		return
	case lost != nil:
		media.dropped = lost.packets
		delete(h.dropped, media.track)
	}
	h.lossEnded(media)
	h.bytes.Add(media.bytes())
	if media.video() {
		h.videos++
	}
	h.waiting = append(h.waiting, media)
}

// forget gives back the room of media that leaves the hold unwritten.
func (h *captureHold) forget(media heldMedia) {
	h.add(-media.bytes())
	if media.video() {
		h.videos--
	}
}

// captureWriteBatch is how many packets give their room back together, once written.
const captureWriteBatch = 256

// heldBatch is media the API has confirmed and the writer has not begun to write.
type heldBatch struct{ media []heldMedia }

// begin takes what is left of batch out of the hold's reach. It keeps its room until the writer calls wrote.
func (h *captureHold) begin(batch *heldBatch) (media []heldMedia, wrote func()) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.confirmed = slices.DeleteFunc(h.confirmed, func(other *heldBatch) bool { return other == batch })
	var bytes int64
	for _, held := range batch.media {
		bytes += held.bytes()
		if held.video() {
			h.videos--
		}
	}
	return batch.media, func() { h.add(-bytes) }
}

type captureRuling int

const (
	captureWait captureRuling = iota
	captureKeep
	captureDrop
)

// take rules on the waiting media. What it keeps goes to the writer's batches in the order it came. It stays in the room
// and can still make way for sound, so there is no moment in which it is counted nowhere.
func (h *captureHold) take(rule func(heldMedia) captureRuling) []*heldBatch {
	h.mu.Lock()
	defer h.mu.Unlock()
	var kept, waiting []heldMedia
	for _, media := range h.waiting {
		switch rule(media) {
		case captureWait:
			waiting = append(waiting, media)
		case captureKeep:
			kept = append(kept, media)
		case captureDrop:
			h.forget(media)
		}
	}
	h.waiting = waiting
	var batches []*heldBatch
	for media := range slices.Chunk(kept, captureWriteBatch) {
		batches = append(batches, &heldBatch{media: media})
	}
	h.confirmed = append(h.confirmed, batches...)
	return batches
}

func (h *captureHold) empty() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.waiting) == 0
}
