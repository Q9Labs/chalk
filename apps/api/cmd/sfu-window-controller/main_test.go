package main

import (
	"bytes"
	"log/slog"
	"net"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/digitalocean"
)

func TestNotifySystemdReady(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("sd_notify is Linux-only")
	}
	path := filepath.Join(t.TempDir(), "notify.sock")
	listener, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: path, Net: "unixgram"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	t.Setenv("NOTIFY_SOCKET", path)
	if err := notifySystemdReady(); err != nil {
		t.Fatal(err)
	}
	if err := listener.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 32)
	n, err := listener.Read(buf)
	if err != nil {
		t.Fatal(err)
	}
	if string(buf[:n]) != "READY=1" {
		t.Fatalf("unexpected readiness notification %q", buf[:n])
	}
}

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
