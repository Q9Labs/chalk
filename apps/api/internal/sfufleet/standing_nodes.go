package sfufleet

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"time"
)

// standingNodesPerRegion bounds a region's live standing nodes: the one that serves, its replacement, and two older
// ones still draining their last classes when releases come quickly.
const standingNodesPerRegion = 4

// maxNodeLife is how long any node may live: its capture worker's identity lasts a week, and a node drains at
// MaxWindowNodeAge, a day before. One still alive past it is reported every hour (sfu_window.overdue).
const maxNodeLife = MaxWindowNodeAge + 24*time.Hour

var regionSlug = regexp.MustCompile(`^[a-z]{3}[0-9]{1,2}$`)

// validRegions reports whether every region is a region slug named once.
func validRegions(regions []string) bool {
	for i, region := range regions {
		if !regionSlug.MatchString(region) || slices.Contains(regions[:i], region) {
			return false
		}
	}
	return true
}

// keepStanding keeps one standing node serving in each of the policy's regions, blue/green. A standing node that
// cannot serve this controller (another build, too old, lost) keeps taking new Episodes until a replacement in its
// region serves; only then does it drain, and its live Episodes, their late joiners and their captures stay on it
// until they end, after which the ordinary drain deletes it. A replacement that never becomes ready is deleted at the
// boot timeout and the old node keeps serving, so a failed rollout costs no call. Retiring creates nothing; a region
// taken out of the policy drains its nodes. It returns the region of each standing node it started.
func (r *Reconciler) keepStanding(ctx context.Context, state Snapshot, observed map[string]Health) (started []string, problems error) {
	for _, node := range state.Nodes {
		if node.Standing && node.Phase == Serving && !slices.Contains(r.policy.StandingRegions, node.Region) {
			problems = errors.Join(problems, r.drain(ctx, node, DrainExcess, observed[node.ID]))
		}
	}
	for _, region := range r.policy.StandingRegions {
		start, err := r.keepRegion(ctx, state, region, observed)
		problems = errors.Join(problems, err)
		if start {
			started = append(started, region)
		}
	}
	return started, problems
}

// keepRegion starts a standing node in region when none serves or may serve soon (start reports it), or drains every
// standing node there but the newest that serves.
func (r *Reconciler) keepRegion(ctx context.Context, state Snapshot, region string, observed map[string]Health) (start bool, err error) {
	healthy, stale, waiting := r.standingInRegion(state, region, observed)
	if len(healthy) == 0 {
		if waiting > 0 || r.policy.Retire {
			return false, nil
		}
		r.log.InfoContext(ctx, "SFU standing node starting", "event", "sfu_window.standing_start", "region", region,
			"replacing", len(stale))
		_, err := r.create(ctx, Node{Region: region, Standing: true}, standingNodesPerRegion*len(r.policy.StandingRegions))
		return err == nil, err
	}
	// The newest compatible node serves the region; every other one drains, but only while it admits new Episodes. A
	// compatible node whose host guard closed (CPU steal, memory) is not replaced, since the guard may reopen, and nothing
	// is fenced for it: the old node keeps taking calls until the newest one admits again.
	keep := slices.MaxFunc(healthy, func(a, b Node) int { return a.CreatedAt.Compare(b.CreatedAt) })
	if !observed[keep.ID].online() {
		return false, nil
	}
	var problems error
	for _, node := range append(healthy, stale...) {
		if node.ID == keep.ID {
			continue
		}
		reason := DrainReplaced
		if _, answered := observed[node.ID]; !answered {
			reason = DrainLost
		}
		problems = errors.Join(problems, r.drain(ctx, node, reason, observed[node.ID]))
	}
	return false, problems
}

// alarmOverdue reports, at most hourly, a node alive past maxNodeLife: a drain that never ends or a node the journal
// lost track of keeps costing money, and its capture worker can no longer prove who it is.
func (r *Reconciler) alarmOverdue(ctx context.Context, node Node, now time.Time) {
	if node.CreatedAt.IsZero() || now.Sub(node.CreatedAt) < maxNodeLife {
		delete(r.overdue, node.ID)
		return
	}
	if last, ok := r.overdue[node.ID]; ok && now.Sub(last) < time.Hour {
		return
	}
	r.overdue[node.ID] = now
	r.log.WarnContext(ctx, "SFU window node outlived its capture identity", "event", "sfu_window.overdue", "node", node.ID,
		"phase", node.Phase, "standing", node.Standing, "region", node.Region, "age", now.Sub(node.CreatedAt).Round(time.Minute).String())
}

// standingInRegion sorts the region's standing nodes: healthy ones serve this controller's build, stale ones answered
// incompatible or stopped answering, and waiting counts those that may serve soon: booting, or serving with a probe
// that only just failed.
func (r *Reconciler) standingInRegion(state Snapshot, region string, observed map[string]Health) (healthy, stale []Node, waiting int) {
	for _, node := range state.Nodes {
		if !node.Standing || node.Region != region {
			continue
		}
		switch node.Phase {
		case Starting:
			waiting++
		case Serving:
			health, answered := observed[node.ID]
			_, recent := r.served(node.ID, state.ObservedAt)
			switch {
			case answered && health.Incompatible == "":
				healthy = append(healthy, node)
			case answered || !recent:
				stale = append(stale, node)
			default:
				waiting++
			}
		}
	}
	return healthy, stale, waiting
}
