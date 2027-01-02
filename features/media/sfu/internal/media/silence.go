package media

import (
	"log/slog"
	"time"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// The API renews every standing grant and then tells the node that the pass was complete. While
// passes arrive, a source they stopped renewing has lost its authorization and its lease runs out.
// When passes stop, the API or its database is down and nobody has decided anything, so the node
// keeps the leases that are open, for at most SFU_CONTROL_SILENCE_HOLD after the last pass. A
// revoke still closes its source at once, and a closed lease is never opened here.

// States of the control silence, as its event reports them.
const (
	silenceStarted = "started"
	silenceExpired = "hold_expired" // the hold ran out while the API was still silent
	silenceEnded   = "ended"
)

// controlSilence is what the node knows of the API's renewal passes. n.mu guards it.
type controlSilence struct {
	lastPass int64  // monotonic, 0 until the first pass: an API that sends none never arms the hold
	state    string // silenceStarted or silenceExpired during a silence, else empty
}

// LeasePass records a complete renewal pass and ends a silence.
func (n *Node) LeasePass() {
	n.mu.Lock()
	defer n.mu.Unlock()
	now := monotonic()
	if n.silence.state != "" {
		n.traceSilence(slog.LevelInfo, silenceEnded, now, n.sourceLeases())
	}
	n.silence = controlSilence{lastPass: now}
}

// holdThroughSilence extends the open leases while the API is silent. The control loop calls it
// every guardInterval, well inside the ControlSilenceAfter each extension lasts.
func (n *Node) holdThroughSilence(now int64) {
	n.mu.Lock()
	defer n.mu.Unlock()
	after, hold := int64(n.cfg.ControlSilenceAfter), int64(n.cfg.ControlSilenceHold)
	last := n.silence.lastPass
	if hold == 0 || last == 0 || now-last < after {
		return
	}
	end := last + hold
	if now >= end {
		if n.silence.state != silenceExpired {
			n.silence.state = silenceExpired
			n.traceSilence(slog.LevelWarn, silenceExpired, now, n.sourceLeases())
		}
		return
	}
	until, held := min(now+after, end), 0
	for _, authority := range n.sources.All() {
		window := authority.window.Load()
		// The last passes left out a source whose grant is older than they are: its revoke was lost
		// before the silence, so its lease still runs out.
		if !window.open(now) || window.renewed < last-after {
			continue
		}
		held++
		if until > window.until {
			extended := *window
			extended.until = until
			authority.window.Store(&extended)
		}
	}
	if n.silence.state == "" {
		n.silence.state = silenceStarted
		n.traceSilence(slog.LevelWarn, silenceStarted, now, held)
	}
}

// traceSilence logs a change of the silence with the open source leases and the time since the
// last pass. The caller holds n.mu.
func (n *Node) traceSilence(level slog.Level, state string, now int64, held int) {
	n.trail(level, EventControlSilence, protocol.Scope{}, "state", state, "held", held, "outage_ms", time.Duration(now-n.silence.lastPass).Milliseconds())
}
