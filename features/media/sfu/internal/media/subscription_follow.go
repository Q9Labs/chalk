package media

import "github.com/q9labs/chalk/features/media/sfu/protocol"

// follow points the translator and the packet interest at target, the layer
// reselect chose for reason. It returns the layer this subscription waits to
// switch to, which needs a keyframe, or -1. The caller holds s.mu.
func (s *subscription) follow(target int, reason string, views []layerView) int {
	current := s.translator.layer()
	if current >= 0 && !views[current].active {
		if target < 0 && reason == protocol.PauseSourceInactive && s.pubRunning() {
			// The forwarded layer went quiet and nothing replaces it. Its next packet
			// continues the same stream, so keep reading it: dropping that delta frame
			// and asking for a keyframe would turn every quiet gap into a freeze.
			s.interest.Store(1 << current)
			return -1
		}
		// The layer is paused or being left: it may resume mid-GOP, so its segment
		// ends here and any layer, that one included, restarts on a keyframe.
		s.translator.stop()
		current = -1
	}
	switch {
	case target < 0:
		s.translator.stop()
		s.interest.Store(0)
		return -1
	case target == current:
		s.interest.Store(1 << target)
		return -1
	}
	interest := uint32(1) << target
	if current >= 0 {
		interest |= 1 << current
	}
	s.interest.Store(interest)
	return target
}

// pubRunning reports whether the publication is neither held nor closed, so an
// inactive layer only went quiet. A held (muted or paused) or closed publication
// is a real pause, and its resume must restart on a keyframe.
func (s *subscription) pubRunning() bool {
	return !s.pub.held.Load() && !s.pub.closed.Load()
}
