package media

import "math"

// closeLossWindow reads the loss of the packets reported since the last window: heavy loss lowers the
// estimate and marks the path lossy, light loss holds it.
func (e *bandwidthEstimator) closeLossWindow(now int64) {
	loss := float64(e.lost) / float64(e.total)
	e.lossShare = loss
	switch {
	case loss > lossHigh:
		e.lossAt, e.heavyLoss = now, e.heavyLoss || !e.probed
	case loss <= lossLow && e.heavyLoss:
		e.heavyLoss, e.lossCleared = false, true
	}
	switch {
	case loss > lossHigh && now-e.decreased > int64(decreaseSpacing):
		e.lower(causeLoss, math.Max(e.estimate*(1-0.5*loss), minEstimate), e.acked(), now)
	case loss > lossLow:
		e.holding = true
	default:
		e.holding = e.trend.signal == signalUnderuse
	}
	e.lost, e.total, e.probed = 0, 0, false
}
