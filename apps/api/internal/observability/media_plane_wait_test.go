package observability

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// A call told to wait for a booting node logs chalk_sfu.capacity_wait at Info and never
// chalk_sfu.overflow, which pages through sfu-overflow.apl; a real refusal still logs overflow.
func TestACapacityWaitNeverLogsAnOverflow(t *testing.T) {
	for _, test := range []struct {
		reason       mediaplane.PlacementReason
		event, level string
	}{
		{mediaplane.PlacementCapacityWait, `"event":"chalk_sfu.capacity_wait"`, `"level":"INFO"`},
		{mediaplane.PlacementOverflowNoRoom, `"event":"chalk_sfu.overflow"`, `"level":"WARN"`},
	} {
		var logs bytes.Buffer
		telemetry := NewMediaPlaneResolutionTelemetry(slog.New(slog.NewJSONHandler(&logs, nil)))
		telemetry.RecordPlacement(context.Background(), mediaplane.ProviderChalkSFU, test.reason)
		line := logs.String()
		if !strings.Contains(line, test.event) || !strings.Contains(line, test.level) || strings.Count(line, "\n") != 1 {
			t.Errorf("%s logged %q, want one %s line with %s", test.reason, line, test.level, test.event)
		}
	}
}
