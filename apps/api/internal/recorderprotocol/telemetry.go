package recorderprotocol

// TelemetryRequest asks where the calling worker exports its logs, traces and metrics. It carries
// nothing: the worker's mTLS identity is the whole request.
type TelemetryRequest struct{}

// TelemetryResponse is the API's own OTLP export, offered to a worker whose unit names no
// endpoint, such as a node of the on-demand fleet. Each map holds the ingest headers of one
// signal (an Authorization token and the dataset), so neither side may log it.
type TelemetryResponse struct {
	Endpoint       string            `json:"endpoint"`
	LogsHeaders    map[string]string `json:"logs_headers"`
	TracesHeaders  map[string]string `json:"traces_headers"`
	MetricsHeaders map[string]string `json:"metrics_headers"`
}
