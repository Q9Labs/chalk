package recorderworker

import (
	"context"
	"errors"
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
)

// TelemetryExport asks the control plane where this worker exports its telemetry. It returns the
// zero export when the API offers none (204) or predates the route (404), so a worker on an older
// API runs as before. An answer a retry would not change is marked observability.ErrWorkerExportRefused.
// The export holds ingest tokens; it stays in memory and is never logged.
func (c *ControlPlaneClient) TelemetryExport(ctx context.Context) (observability.WorkerExport, error) {
	body, status, err := c.do(ctx, http.MethodPost, recorderprotocol.RouteTelemetry.Path(), recorderprotocol.TelemetryRequest{}, ControlPlaneResponseLimit)
	defer clear(body)
	switch {
	case err != nil && status == http.StatusNotFound:
		return observability.WorkerExport{}, nil
	case err != nil && errors.Is(err, ErrControlPlaneRetryable):
		return observability.WorkerExport{}, err
	case err != nil:
		return observability.WorkerExport{}, errors.Join(observability.ErrWorkerExportRefused, err)
	case status == http.StatusNoContent:
		return observability.WorkerExport{}, nil
	}
	var response recorderprotocol.TelemetryResponse
	if err := decodeBoundedJSON(body, &response, ControlPlaneResponseLimit); err != nil {
		return observability.WorkerExport{}, errors.Join(observability.ErrWorkerExportRefused, ProtocolError{Err: protocolCheck("telemetry response")})
	}
	export := observability.WorkerExport{Endpoint: response.Endpoint, Headers: observability.OTLPHeaders{
		Logs: response.LogsHeaders, Traces: response.TracesHeaders, Metrics: response.MetricsHeaders,
	}}
	if !export.Enabled() {
		return observability.WorkerExport{}, errors.Join(observability.ErrWorkerExportRefused, ProtocolError{Err: protocolCheck("telemetry response names no usable export")})
	}
	return export, nil
}
