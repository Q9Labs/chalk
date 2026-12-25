package recorderworker

import (
	"context"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
)

// captureSenderReportTrack reads the pairs of wall and RTP time that show when
// a sender's RTP clock stopped or was rewritten.
type captureSenderReportTrack interface {
	ReadRTCP() ([]rtcp.Packet, interceptor.Attributes, error)
	SetRTCPReadDeadline(time.Time) error
}

// Reports only refine the track clock. A failed report read stops the
// refinement for that track; an error event here would end the Capture
// attempt, and the RTP reader already reports a dead track.
func startCaptureSenderReports(ctx context.Context, mid string, track CaptureMediaTrack, deadline time.Duration, events chan<- captureRuntimeEvent) func() {
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer func() {
			if recover() != nil {
				sendCaptureRuntimeEvent(ctx, events, captureRuntimeEvent{mid: mid, track: track, err: capturePanicError()})
			}
		}()
		for ctx.Err() == nil {
			if err := track.SetRTCPReadDeadline(time.Now().Add(deadline)); err != nil {
				return
			}
			packets, _, err := track.ReadRTCP()
			if isCaptureReadTimeout(err) {
				continue
			}
			if err != nil {
				return
			}
			for _, packet := range packets {
				report, ok := packet.(*rtcp.SenderReport)
				if !ok {
					continue
				}
				if err := sendCaptureRuntimeEvent(ctx, events, captureRuntimeEvent{mid: mid, track: track, report: report, at: time.Now().UTC()}); err != nil {
					return
				}
			}
		}
	}()
	return func() { <-done }
}

func (w *captureBundleWriter) addSenderReport(track CaptureMediaTrack, report *rtcp.SenderReport) {
	identity := track.CaptureTrack()
	mid := string(identity.MID)
	if binding, ok := w.bindings[mid]; !ok || binding != identity {
		return
	}
	key := trackClockKey(w.active[mid])
	clock := w.clocks[key]
	if clock == nil {
		clock = new(captureTrackClock)
		w.clocks[key] = clock
	}
	clock.observeSenderReport(report, identity.Kind)
}
