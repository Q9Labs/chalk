package recorderworker

import (
	"context"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

// outageControl answers heartbeats as a restarting API would: retryable failures until it is back.
type outageControl struct {
	CaptureControlPlane
	now     *time.Time
	backAt  time.Time
	attempt int
}

func (c *outageControl) Heartbeat(context.Context, recordingpipeline.LeaseInput) (recordingpipeline.Job, error) {
	c.attempt++
	if c.now.Before(c.backAt) {
		return recordingpipeline.Job{}, ErrControlPlaneRetryable
	}
	return recordingpipeline.Job{}, nil
}

// An API restart must not end an active capture. In the worst case the API goes away just as a heartbeat is due,
// one heartbeat interval after the last renewal, so the lease has Lease minus HeartbeatInterval left. The default
// lease must cover a slow single-node deploy (up to about a minute) from there.
func TestDefaultCaptureLeaseRidesThroughAMinuteLongAPIOutage(t *testing.T) {
	for _, outage := range []time.Duration{15 * time.Second, 60 * time.Second} {
		start := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
		now := start
		control := &outageControl{now: &now, backAt: start.Add(outage)}
		config := normalizeCaptureDaemonConfig(CaptureDaemonConfig{
			Now: func() time.Time { return now },
			Wait: func(_ context.Context, delay time.Duration) error {
				now = now.Add(delay)
				return nil
			},
			After: time.After,
		})
		daemon := &CaptureDaemon{control: control, config: config}
		expiresAt := start.Add(config.Lease - config.HeartbeatInterval)
		if _, err := daemon.heartbeat(context.Background(), recordingpipeline.LeaseInput{}, expiresAt); err != nil {
			t.Fatalf("a %s API outage ended the capture after %d heartbeats: %v", outage, control.attempt, err)
		}
	}
}

// The retry still gives up before the lease runs out, so a worker never acts on a lease it may have lost.
func TestCaptureHeartbeatStopsRetryingBeforeTheLeaseRunsOut(t *testing.T) {
	start := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	now := start
	control := &outageControl{now: &now, backAt: start.Add(time.Hour)}
	config := normalizeCaptureDaemonConfig(CaptureDaemonConfig{
		Now:   func() time.Time { return now },
		Wait:  func(_ context.Context, delay time.Duration) error { now = now.Add(delay); return nil },
		After: time.After,
	})
	daemon := &CaptureDaemon{control: control, config: config}
	expiresAt := start.Add(config.Lease - config.HeartbeatInterval)
	if _, err := daemon.heartbeat(context.Background(), recordingpipeline.LeaseInput{}, expiresAt); err == nil {
		t.Fatal("heartbeat succeeded against an API that never came back")
	}
	if !now.Before(expiresAt) {
		t.Fatalf("heartbeat kept retrying until %s, past the lease expiry %s", now, expiresAt)
	}
}
