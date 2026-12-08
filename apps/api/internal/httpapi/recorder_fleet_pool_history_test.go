package httpapi

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
)

type poolPublisherStub struct {
	RecorderFleetControllerService
	err       error
	published int
}

func (s *poolPublisherStub) PublishPool(context.Context, recorderfleet.PoolProjection) error {
	s.published++
	return s.err
}

func TestRecorderFleetPoolHistoryLogsChangesAndAHeartbeat(t *testing.T) {
	var logs bytes.Buffer
	stub := &poolPublisherStub{}
	history := newRecorderFleetPoolHistory(stub, slog.New(slog.NewJSONHandler(&logs, nil)))
	now := time.Date(2026, 11, 24, 1, 44, 0, 0, time.UTC)
	history.now = func() time.Time { return now }
	render := recorderfleet.PoolKey{Environment: "production", Role: "render"}
	publish := func(open bool, capacity int, reason string) {
		t.Helper()
		if err := history.PublishPool(context.Background(), recorderfleet.PoolProjection{Key: render, AdmissionOpen: open, ReadyCapacity: capacity, Reason: reason, ObservedAt: now}); err != nil {
			t.Fatal(err)
		}
	}
	lines := func() int { return strings.Count(logs.String(), `"event":"recorder_fleet.pool"`) }

	publish(false, 0, "no_demand")
	if lines() != 1 {
		t.Fatalf("the first projection of a role must be logged: %d lines", lines())
	}
	now = now.Add(5 * time.Second)
	publish(false, 0, "no_demand")
	if lines() != 1 {
		t.Fatalf("an unchanged projection inside the heartbeat must not be logged again: %d lines", lines())
	}
	publish(false, 0, "warming")
	if lines() != 2 || !strings.Contains(logs.String(), `"reason":"warming"`) {
		t.Fatalf("a changed reason must be logged at once: %s", logs.String())
	}
	now = now.Add(recorderFleetPoolHeartbeat)
	publish(false, 0, "warming")
	if lines() != 3 || !strings.Contains(logs.String(), `"changed":false`) {
		t.Fatalf("an unchanged projection must be logged again after the heartbeat: %s", logs.String())
	}
	if stub.published != 4 {
		t.Fatalf("every projection must still be published: %d", stub.published)
	}

	stub.err = errors.New("database down")
	if err := history.PublishPool(context.Background(), recorderfleet.PoolProjection{Key: render, AdmissionOpen: true, ReadyCapacity: 1, Reason: "ready", ObservedAt: now}); !errors.Is(err, stub.err) {
		t.Fatalf("a failed publish must return its error: %v", err)
	}
	if lines() != 3 {
		t.Fatalf("a projection that was not published must not be logged: %d lines", lines())
	}
}
