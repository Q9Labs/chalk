package observability

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplaneproviders"
)

func TestMediaPlaneResolutionLogsOnlyNewsAtInfo(t *testing.T) {
	cases := []struct {
		name            string
		source, outcome string
		want            string
	}{
		{"default resolved is routine", mediaplaneproviders.ConfigurationSourceDeploymentDefault, mediaplaneproviders.ResolutionOutcomeResolved, ""},
		{"tenant resolved is routine", mediaplaneproviders.ConfigurationSourceTenantManaged, mediaplaneproviders.ResolutionOutcomeResolved, ""},
		{"default unconfigured is news", mediaplaneproviders.ConfigurationSourceDeploymentDefault, mediaplaneproviders.ResolutionOutcomeUnconfigured, "level=INFO"},
		{"disabled is news", mediaplaneproviders.ConfigurationSourceDisabled, mediaplaneproviders.ResolutionOutcomeDisabled, "level=INFO"},
		{"error warns", mediaplaneproviders.ConfigurationSourceDeploymentDefault, mediaplaneproviders.ResolutionOutcomeError, "level=WARN"},
	}
	for _, tc := range cases {
		var logs bytes.Buffer
		telemetry := NewMediaPlaneResolutionTelemetry(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelInfo})))
		telemetry.RecordResolution(context.Background(), mediaplaneproviders.Resolution{ConfigurationSource: tc.source, Outcome: tc.outcome})
		if tc.want == "" && logs.Len() != 0 || tc.want != "" && !strings.Contains(logs.String(), tc.want) {
			t.Errorf("%s: want %q, got %q", tc.name, tc.want, logs.String())
		}
	}
}
