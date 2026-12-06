package digitalocean

import (
	_ "embed"
	"encoding/base64"
	"errors"
	"fmt"
	"net/url"
	"strings"
)

//go:embed sfu_window_telemetry.sh
var sfuWindowTelemetryScript string

// SFUWindowTelemetry is the Axiom OTLP endpoint and ingest headers a window node exports with. The snapshot
// holds no ingest token, so Create sends these in the Droplet's user data. Either header may be empty.
type SFUWindowTelemetry struct {
	Endpoint       string
	MetricsHeaders string
	LogsHeaders    string
}

func (t SFUWindowTelemetry) enabled() bool {
	return t.Endpoint != "" && (t.MetricsHeaders != "" || t.LogsHeaders != "")
}

func (t SFUWindowTelemetry) validate() error {
	if !t.enabled() {
		if t.Endpoint == "" && t.MetricsHeaders == "" && t.LogsHeaders == "" {
			return nil
		}
		return errors.New("window telemetry needs an endpoint and at least one header")
	}
	if !plainBaseURL(t.Endpoint) {
		return errors.New("window telemetry endpoint must be a plain https base URL without a path")
	}
	for name, value := range map[string]string{"metrics": t.MetricsHeaders, "logs": t.LogsHeaders} {
		if strings.ContainsAny(value, "\n\r\x00") || len(value) > 2048 {
			return fmt.Errorf("window telemetry %s headers must be one line of at most 2048 bytes", name)
		}
	}
	return nil
}

// plainBaseURL is true for an https URL with a host and nothing else. The node refuses to start on an
// endpoint with a path or a query (SFU_OTLP_ENDPOINT), so one here would make every window node a dead
// Droplet; the endpoint also lands in a shell edit, so it carries no shell or sed metacharacters.
func plainBaseURL(endpoint string) bool {
	parsed, err := url.Parse(endpoint)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil {
		return false
	}
	return (parsed.Path == "" || parsed.Path == "/") && parsed.RawQuery == "" && parsed.Fragment == "" &&
		!strings.ContainsAny(endpoint, "|&\\\n\r\"' $#?")
}

// SFUWindowTelemetryState is what a controller's settings give its window nodes. Reason is a fixed code, empty
// when both signals export, and never carries a setting's value.
type SFUWindowTelemetryState struct {
	Logs    bool
	Metrics bool
	Reason  string
}

// NewSFUWindowTelemetry reads the controller's settings into the export its window nodes get. Settings that
// cannot work turn export off instead of stopping the controller, because a window without telemetry still
// carries its calls; the state says why, so the controller can log it.
func NewSFUWindowTelemetry(endpoint, metricsHeaders, logsHeaders string) (SFUWindowTelemetry, SFUWindowTelemetryState) {
	t := SFUWindowTelemetry{Endpoint: strings.TrimSpace(endpoint), MetricsHeaders: strings.TrimSpace(metricsHeaders), LogsHeaders: strings.TrimSpace(logsHeaders)}
	switch {
	case t.Endpoint == "" && t.MetricsHeaders == "" && t.LogsHeaders == "":
		return SFUWindowTelemetry{}, SFUWindowTelemetryState{Reason: "not_configured"}
	case t.Endpoint == "":
		return SFUWindowTelemetry{}, SFUWindowTelemetryState{Reason: "no_endpoint"}
	case t.MetricsHeaders == "" && t.LogsHeaders == "":
		return SFUWindowTelemetry{}, SFUWindowTelemetryState{Reason: "no_headers"}
	}
	if err := t.validate(); err != nil {
		reason := "invalid_headers"
		if !plainBaseURL(t.Endpoint) {
			reason = "invalid_endpoint"
		}
		return SFUWindowTelemetry{}, SFUWindowTelemetryState{Reason: reason}
	}
	state := SFUWindowTelemetryState{Logs: t.LogsHeaders != "", Metrics: t.MetricsHeaders != ""}
	switch {
	case !state.Logs:
		state.Reason = "no_log_headers"
	case !state.Metrics:
		state.Reason = "no_metrics_headers"
	}
	return t, state
}

// userData renders the cloud-config that installs the telemetry, or "" when export is off.
func (t SFUWindowTelemetry) userData() string {
	if !t.enabled() {
		return ""
	}
	var out strings.Builder
	out.WriteString("#cloud-config\nwrite_files:\n")
	for _, file := range []struct{ name, mode, content string }{
		{"endpoint", "0600", t.Endpoint}, {"metrics-headers", "0600", t.MetricsHeaders},
		{"log-headers", "0600", t.LogsHeaders}, {"install", "0700", sfuWindowTelemetryScript},
	} {
		if file.content == "" {
			continue
		}
		fmt.Fprintf(&out, "  - path: /run/chalk-window-telemetry/%s\n    permissions: '%s'\n    encoding: b64\n    content: %s\n", file.name, file.mode, base64.StdEncoding.EncodeToString([]byte(file.content)))
	}
	out.WriteString("runcmd:\n  - [/bin/bash, /run/chalk-window-telemetry/install]\n")
	return out.String()
}
