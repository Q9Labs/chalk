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
// or cached. A worker without an export can only tell its own journal, which nobody reads and which goes
// away with the node, so the API writes the row that says whether that worker's logs will arrive.
func recorderWorkerTelemetryHandler(export observability.WorkerExport) http.HandlerFunc {
	return func(w http.ResponseWriter, request *http.Request) {
		ctx := request.Context()
		identity, ok := recorderWorkerRequestIdentity(w, request)
		if !ok {
			return
		}
		if _, ok := decodeRecorderWorkerBody[recorderprotocol.TelemetryRequest](w, request); !ok {
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		log := observability.RequestLogger(ctx).With("event", "recorder.telemetry_export", "source", "control_plane",
			"exporting", export.Enabled(), "worker", identity.WorkerID.String(), "role", string(identity.Role))
		if !export.Enabled() {
			log.WarnContext(ctx, "recorder worker was offered no telemetry export; its logs stay on its node", "reason", "not_offered")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		log.InfoContext(ctx, "recorder worker was offered a telemetry export")
		writeJSON(w, http.StatusOK, recorderprotocol.TelemetryResponse{
			Endpoint: export.Endpoint, LogsHeaders: export.Headers.Logs,
			TracesHeaders: export.Headers.Traces, MetricsHeaders: export.Headers.Metrics,
		})
	}
}
