package observability

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type recordingFieldsKey struct{}

// RecordingFields name the Recording work a log row or span belongs to. Every recorder row
// carries them, so one query by recording_id or job_id returns the whole attempt.
type RecordingFields struct {
	TenantID     string
	EpisodeID    string
	RecordingID  string
	JobID        string
	Attempt      int
	CaptureEpoch int64
}

func ContextWithRecordingFields(ctx context.Context, fields RecordingFields) context.Context {
	return context.WithValue(ctx, recordingFieldsKey{}, fields)
}

func recordingFieldsFromContext(ctx context.Context) (RecordingFields, bool) {
	fields, ok := ctx.Value(recordingFieldsKey{}).(RecordingFields)
	return fields, ok
}

func (fields RecordingFields) attrs() []slog.Attr {
	return []slog.Attr{
		slog.String("tenant_id", fields.TenantID), slog.String("episode_id", fields.EpisodeID),
		slog.String("recording_id", fields.RecordingID), slog.String("job_id", fields.JobID),
		slog.Int("attempt", fields.Attempt), slog.Int64("capture_epoch", fields.CaptureEpoch),
	}
}

// WorkerTelemetry is the telemetry of a process that has no HTTP server, such as a recorder
// worker. It exports logs, traces and metrics the way the API does and installs the logger as
// the process default, so every slog call in the worker is exported and correlated.
type WorkerTelemetry struct {
	runtime     Runtime
	diagnostics Diagnostics
}

// StartWorker reads CHALK_RECORDER_OTLP_ENDPOINT and CHALK_RECORDER_OTLP_INSECURE. The OTLP
// exporters read their own OTEL_EXPORTER_OTLP_*_HEADERS, which carry the ingest credential.
// Without an endpoint nothing is exported and logs go to output only.
func StartWorker(ctx context.Context, service string, getenv func(string) string, output io.Writer) (WorkerTelemetry, error) {
	return StartRecorderWorker(ctx, service, getenv, output, nil)
}

// WorkerExportSource asks the recorder control plane where a worker exports.
type WorkerExportSource func(context.Context) (WorkerExport, error)

// StartRecorderWorker is StartWorker for a recorder worker. When the unit names no endpoint, it
// asks the control plane, which answers with the API's own export over the worker's mTLS
// identity. A node made by the on-demand fleet has nothing else: its user data and image may hold
// no ingest token. A failed or empty answer leaves export off; it never stops the worker.
func StartRecorderWorker(ctx context.Context, service string, getenv func(string) string, output io.Writer, source WorkerExportSource) (WorkerTelemetry, error) {
	insecure, err := parseOptionalBool(getenv("CHALK_RECORDER_OTLP_INSECURE"))
	if err != nil {
		return WorkerTelemetry{}, fmt.Errorf("CHALK_RECORDER_OTLP_INSECURE: %w", err)
	}
	config := Config{
		Environment:  strings.TrimSpace(getenv("CHALK_RECORDER_ENVIRONMENT")),
		LogFormat:    LogFormatText,
		OTLPEndpoint: strings.TrimSpace(getenv("CHALK_RECORDER_OTLP_ENDPOINT")),
		OTLPInsecure: insecure,
		Service:      service,
		Version:      strings.TrimSpace(getenv("CHALK_RECORDER_VERSION")),
	}
	exportSource, offReason := "unit", ""
	if config.OTLPEndpoint == "" {
		exportSource, offReason = "none", "no_endpoint"
		if source != nil {
			exportSource = "control_plane"
			export, outcome := fetchWorkerExport(ctx, source)
			if outcome == "" {
				config.OTLPEndpoint, config.OTLPInsecure, config.OTLPHeaders = export.Endpoint, false, export.Headers
			}
			offReason = outcome
		}
	}
	runtime, err := Start(ctx, config)
	if err != nil {
		return WorkerTelemetry{}, fmt.Errorf("start recorder telemetry: %w", err)
	}
	diagnostics := New(config, output)
	slog.SetDefault(diagnostics.Logger())
	// One line per process says where its telemetry goes, so a node whose rows never arrive is
	// explained by its journal, and a node whose rows do arrive says how it got its export.
	if offReason == "" {
		slog.InfoContext(ctx, "recorder telemetry export on", "event", "recorder.telemetry_export", "source", exportSource, "exporting", true)
	} else {
		slog.WarnContext(ctx, "recorder telemetry export is off; logs stay in the journal", "event", "recorder.telemetry_export", "source", exportSource, "exporting", false, "reason", offReason)
	}
	return WorkerTelemetry{runtime: runtime, diagnostics: diagnostics}, nil
}

const (
	workerExportAttempts = 3
	workerExportTimeout  = 5 * time.Second
	workerExportPause    = 2 * time.Second
)

// fetchWorkerExport returns the export, or the bounded reason it has none: "not_offered" when the
// control plane exports nothing or predates the route, "control_plane_unavailable" when it did not
// answer after a few short tries. It never returns the error text, which can name hosts.
func fetchWorkerExport(ctx context.Context, source WorkerExportSource) (WorkerExport, string) {
	for attempt := 1; ; attempt++ {
		attemptCtx, cancel := context.WithTimeout(ctx, workerExportTimeout)
		export, err := source(attemptCtx)
		cancel()
		switch {
		case err == nil && export.Enabled():
			return export, ""
		case err == nil:
			return WorkerExport{}, "not_offered"
		case attempt >= workerExportAttempts || ctx.Err() != nil:
			return WorkerExport{}, "control_plane_unavailable"
		}
		select {
		case <-ctx.Done():
			return WorkerExport{}, "control_plane_unavailable"
		case <-time.After(workerExportPause):
		}
	}
}

// OTLPHeaders are the ingest headers of each signal, as OTEL_EXPORTER_OTLP_*_HEADERS carry them.
type OTLPHeaders struct {
	Logs    map[string]string
	Traces  map[string]string
	Metrics map[string]string
}

// WorkerExport is where the API lets a recorder worker export: the API's own OTLP endpoint and
// ingest headers, so worker rows land in the datasets the API's rows land in. It carries ingest
// tokens; never log it.
type WorkerExport struct {
	Endpoint string
	Headers  OTLPHeaders
}

// Enabled is true when the export names an HTTPS endpoint and a header for every signal. An
// exporter without its header is refused on every batch, so the API offers all or nothing.
func (export WorkerExport) Enabled() bool {
	parsed, err := url.Parse(export.Endpoint)
	return err == nil && parsed.Scheme == "https" && parsed.Host != "" && parsed.User == nil &&
		len(export.Headers.Logs) > 0 && len(export.Headers.Traces) > 0 && len(export.Headers.Metrics) > 0
}

// NewWorkerExport builds the export the API offers its recorder workers from the API's own
// endpoint and the OTEL_EXPORTER_OTLP_*_HEADERS of its environment. It is the zero value when
// the API exports nothing over HTTPS or lacks a header for any signal.
func NewWorkerExport(endpoint string, getenv func(string) string) WorkerExport {
	export := WorkerExport{Endpoint: strings.TrimSpace(endpoint), Headers: OTLPHeaders{
		Logs:    ParseOTLPHeaders(getenv("OTEL_EXPORTER_OTLP_LOGS_HEADERS")),
		Traces:  ParseOTLPHeaders(getenv("OTEL_EXPORTER_OTLP_TRACES_HEADERS")),
		Metrics: ParseOTLPHeaders(getenv("OTEL_EXPORTER_OTLP_METRICS_HEADERS")),
	}}
	if !export.Enabled() {
		return WorkerExport{}
	}
	return export
}

// ParseOTLPHeaders reads an OTEL_EXPORTER_OTLP_*_HEADERS value (comma-separated key=value pairs,
// values percent-encoded) the way the OTLP exporters read it, and drops a malformed pair.
func ParseOTLPHeaders(value string) map[string]string {
	headers := map[string]string{}
	for _, pair := range strings.Split(value, ",") {
		name, raw, found := strings.Cut(pair, "=")
		name = strings.TrimSpace(name)
		if !found || name == "" || strings.ContainsAny(name, " \t\r\n:") {
			continue
		}
		decoded, err := url.PathUnescape(raw)
		if err != nil || strings.ContainsAny(decoded, "\r\n") {
			continue
		}
		headers[name] = strings.TrimSpace(decoded)
	}
	if len(headers) == 0 {
		return nil
	}
	return headers
}

// Close flushes pending exports. Call it before the process exits; a failed flush is reported on
// stderr, because the process is already ending.
func (t WorkerTelemetry) Close(program string, stderr io.Writer) {
	ctx, cancel := TelemetryShutdownContext()
	defer cancel()
	if err := t.runtime.Shutdown(ctx); err != nil {
		fmt.Fprintf(stderr, "%s: shutdown telemetry: %v\n", program, err)
	}
}

func parseOptionalBool(value string) (bool, error) {
	if strings.TrimSpace(value) == "" {
		return false, nil
	}
	return strconv.ParseBool(strings.TrimSpace(value))
}
