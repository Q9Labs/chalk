package httpapi

import (
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
)

// NewRecorderTelemetryRouter serves the route a recorder worker asks where its telemetry goes. It sits
// beside the worker router, behind the same mTLS identity check, and serves nothing when that router
// would serve nothing.
func NewRecorderTelemetryRouter(service RecorderWorkerService, verifier RecorderWorkerVerifier, export observability.WorkerExport) http.Handler {
	r := chi.NewRouter()
	if service != nil && verifier != nil {
		r.With(func(next http.Handler) http.Handler { return requireRecorderWorker(verifier, next) }).
			Post(recorderprotocol.RouteTelemetry.Path(), recorderWorkerTelemetryHandler(export))
	}
	return r
}

// recorderWorkerTelemetryHandler answers an authenticated worker with the recorder workers' export, or
// 204 when the API offers none (the zero export). The answer carries ingest tokens: it is never logged
// or cached.
func recorderWorkerTelemetryHandler(export observability.WorkerExport) http.HandlerFunc {
	return func(w http.ResponseWriter, request *http.Request) {
		if _, ok := recorderWorkerRequestIdentity(w, request); !ok {
			return
		}
		if _, ok := decodeRecorderWorkerBody[recorderprotocol.TelemetryRequest](w, request); !ok {
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		if !export.Enabled() {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		writeJSON(w, http.StatusOK, recorderprotocol.TelemetryResponse{
			Endpoint: export.Endpoint, LogsHeaders: export.Headers.Logs,
			TracesHeaders: export.Headers.Traces, MetricsHeaders: export.Headers.Metrics,
		})
	}
}
