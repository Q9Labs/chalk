package recorderworker

import (
	"log/slog"
	"time"
)

// roomLossReport is the least time a line of the log covers, so that room which comes and goes by the packet does not
// make a line for each.
const roomLossReport = time.Second

// roomLoss is what a track lost for want of room and the log does not say yet.
type roomLoss struct {
	since   time.Time // when the first of them arrived
	packets int
}

// countLoss counts media alone, because what was dropped before it is counted already. The caller has h.mu.
func (h *captureHold) countLoss(media heldMedia) {
	loss := h.unlogged[media.track]
	if loss == nil {
		loss = &roomLoss{since: media.at}
		h.unlogged[media.track] = loss
	}
	if media.at.Before(loss.since) {
		loss.since = media.at
	}
	loss.packets++
}

// lossEnded logs what media's track lost before it, now that the hold takes from it again. The caller has h.mu.
func (h *captureHold) lossEnded(media heldMedia) {
	if loss := h.unlogged[media.track]; loss != nil && media.at.Sub(loss.since) >= roomLossReport {
		h.logLoss(media.track, loss)
	}
}

// logLosses logs the losses that nothing ended.
func (h *captureHold) logLosses() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for track, loss := range h.unlogged {
		h.logLoss(track, loss)
	}
}

func (h *captureHold) logLoss(track CaptureMediaTrack, loss *roomLoss) {
	delete(h.unlogged, track)
	identity := track.CaptureTrack()
	slog.Warn("the worker's room for unsaved media was full; the Recording has a gap there",
		"event", "recording.capture_room_lost_packets", "mid", identity.MID.String(), "kind", string(identity.Kind), "source", string(identity.Source),
		"packets", loss.packets, "reason", "room_full", "since", loss.since.UTC())
}
