package observability

import (
	"log/slog"
	"testing"
	"time"
)

func TestChangeGateLogsFirstChangedAndHeartbeatStatesAtInfo(t *testing.T) {
	clock := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
	gate := NewChangeGate[string](5 * time.Minute)
	gate.now = func() time.Time { return clock }
	steps := []struct {
		advance time.Duration
		state   string
		want    slog.Level
	}{
		{0, "idle", slog.LevelInfo},
		{4 * time.Second, "idle", slog.LevelDebug},
		{4 * time.Second, "idle", slog.LevelDebug},
		{4 * time.Second, "scaling", slog.LevelInfo},
		{4 * time.Second, "scaling", slog.LevelDebug},
		{4 * time.Second, "idle", slog.LevelInfo},
		{5 * time.Minute, "idle", slog.LevelInfo},
		{time.Second, "idle", slog.LevelDebug},
	}
	for i, step := range steps {
		clock = clock.Add(step.advance)
		if got := gate.Level(step.state); got != step.want {
			t.Fatalf("step %d (%s): level %v, want %v", i, step.state, got, step.want)
		}
	}
}
