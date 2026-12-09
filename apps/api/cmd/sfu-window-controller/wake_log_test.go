package main

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

func TestAnUnchangedWindowPlanIsLoggedOnlyOnTheFirstPassAndOnChange(t *testing.T) {
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelInfo})))
	defer slog.SetDefault(previous)
	plans := observability.NewChangeGate[sfufleet.Result](planHeartbeat)
	steady := sfufleet.Result{Serving: 1, Online: 1}
	scaled := sfufleet.Result{Serving: 2, Online: 2}
	for _, result := range []sfufleet.Result{steady, steady, steady, scaled, scaled} {
		logPass(plans, result, nil, false)
	}
	if got := strings.Count(logs.String(), "SFU window plan"); got != 2 {
		t.Fatalf("want the first pass and the change, got %d:\n%s", got, logs.String())
	}
}
