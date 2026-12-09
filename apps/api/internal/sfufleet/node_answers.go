package sfufleet

import "time"

// nodeAnswer is the boot a window node last answered from and when its probes began failing, zero
// while they succeed.
type nodeAnswer struct {
	incarnation  string
	failingSince time.Time
}

// lostAfter is how long a window node's probes may fail before the plan stops counting its classes
// as served and packs them again elsewhere, so recovery finds room.
const lostAfter = time.Minute

// remember records a probe's outcome for the node.
func (r *Reconciler) remember(node string, health Health, err error, now time.Time) {
	answer := r.answers[node]
	switch {
	case err == nil:
		answer = nodeAnswer{incarnation: health.Incarnation}
	case answer.failingSince.IsZero():
		answer.failingSince = now
	}
	r.answers[node] = answer
}

// served is the boot a window node last answered from and whether its classes still count as served
// there: they do until its probes have failed for lostAfter.
func (r *Reconciler) served(node string, now time.Time) (string, bool) {
	answer := r.answers[node]
	return answer.incarnation, answer.failingSince.IsZero() || now.Sub(answer.failingSince) < lostAfter
}
