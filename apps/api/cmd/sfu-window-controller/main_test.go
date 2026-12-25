package main

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/digitalocean"
)

// A controller whose window nodes keep their logs says so once at start, with a code and no setting's value.
func TestTheControllerSaysWhetherItsWindowNodesExportLogs(t *testing.T) {
	for _, tc := range []struct {
		endpoint, metrics, logs string
		want                    string
	}{
		{"https://otlp.example", "Authorization=Bearer%20synthetic-m", "Authorization=Bearer%20synthetic-l", "level=INFO msg=\"SFU window node telemetry\" event=sfu_window.telemetry logs_export=true metrics_export=true\n"},
		{"https://otlp.example", "Authorization=Bearer%20synthetic-m", "", "level=WARN msg=\"SFU window node telemetry\" event=sfu_window.telemetry logs_export=false metrics_export=true reason=no_log_headers\n"},
		{"", "Authorization=Bearer%20synthetic-m", "Authorization=Bearer%20synthetic-l", "level=WARN msg=\"SFU window node telemetry\" event=sfu_window.telemetry logs_export=false metrics_export=false reason=no_endpoint\n"},
		{"https://otlp.example/v1/logs", "", "Authorization=Bearer%20synthetic-l", "level=WARN msg=\"SFU window node telemetry\" event=sfu_window.telemetry logs_export=false metrics_export=false reason=invalid_endpoint\n"},
	} {
		var lines bytes.Buffer
		_, state := digitalocean.NewSFUWindowTelemetry(tc.endpoint, tc.metrics, tc.logs)
		logWindowTelemetry(slog.New(slog.NewTextHandler(&lines, &slog.HandlerOptions{ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
			if a.Key == slog.TimeKey {
				return slog.Attr{}
			}
			return a
		}})), state)
		if lines.String() != tc.want {
			t.Errorf("line = %q, want %q", lines.String(), tc.want)
		}
		if strings.Contains(lines.String(), "synthetic") || strings.Contains(lines.String(), "otlp.example") {
			t.Errorf("the line carries a setting: %s", lines.String())
		}
	}
}
