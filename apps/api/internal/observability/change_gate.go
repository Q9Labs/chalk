package observability

import (
	"log/slog"
	"time"
)

// ChangeGate keeps a polling loop's status line out of the log until it says something new. A loop that
// reconciles every few seconds reports the same state nearly every time, and each copy is a billed log row.
// Level returns Info for the first state, for any change, and once per heartbeat so a quiet loop still shows
// it is alive; every other call returns Debug. It is for one goroutine and is not safe for concurrent use.
type ChangeGate[T comparable] struct {
	heartbeat time.Duration
	now       func() time.Time
	last      T
	loggedAt  time.Time
	seen      bool
}

// NewChangeGate returns a gate that logs an unchanged state at Info once per heartbeat.
func NewChangeGate[T comparable](heartbeat time.Duration) *ChangeGate[T] {
	return &ChangeGate[T]{heartbeat: heartbeat, now: time.Now}
}

// Level reports the level the state's log line belongs at.
func (g *ChangeGate[T]) Level(state T) slog.Level {
	now := g.now()
	if g.seen && g.last == state && now.Sub(g.loggedAt) < g.heartbeat {
		return slog.LevelDebug
	}
	g.last, g.loggedAt, g.seen = state, now, true
	return slog.LevelInfo
}
