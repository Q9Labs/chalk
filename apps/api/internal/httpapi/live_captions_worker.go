package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/livecaptions"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// LiveCaptionWork is the caption worker's side of live captions.
type LiveCaptionWork interface {
	Work(ctx context.Context, workerID utilities.ID) ([]livecaptions.Call, error)
	Publish(workerID utilities.ID, update livecaptions.Update) error
}

type liveCaptionWorkResponse struct {
	Calls []livecaptions.Call `json:"calls"`
}

// newLiveCaptionWorkerRouter serves the caption worker on the mTLS listener. The worker shares the capture
// worker's certificate because both run beside the same SFU and read the same tap.
func newLiveCaptionWorkerRouter(captions LiveCaptionWork, verifier RecorderWorkerVerifier) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /internal/v1/live-captions/work", func(w http.ResponseWriter, r *http.Request) {
		workerID, ok := captionWorkerID(w, r)
		if !ok {
			return
		}
		calls, err := captions.Work(r.Context(), workerID)
		if err != nil {
			writeServiceUnavailable(w)
			return
		}
		writeJSON(w, http.StatusOK, liveCaptionWorkResponse{Calls: calls})
	})
	mux.HandleFunc("POST /internal/v1/live-captions/updates", func(w http.ResponseWriter, r *http.Request) {
		workerID, ok := captionWorkerID(w, r)
		if !ok {
			return
		}
		update, err := decodeJSONBody[livecaptions.Update](r)
		if err != nil {
			writeError(w, http.StatusBadRequest, "request.invalid", "Invalid caption update")
			return
		}
		if err := captions.Publish(workerID, update); errors.Is(err, livecaptions.ErrUnknownCall) {
			writeError(w, http.StatusNotFound, "live_captions.no_viewers", "Nobody reads captions in this call")
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	return requireRecorderWorker(verifier, mux)
}

func captionWorkerID(w http.ResponseWriter, r *http.Request) (utilities.ID, bool) {
	identity, ok := recorderWorkerIdentity(r.Context())
	if !ok || identity.Role != workeridentity.RoleCapture {
		writeError(w, http.StatusForbidden, "worker.role_forbidden", "Only a capture worker may send captions")
		return utilities.ID{}, false
	}
	return identity.WorkerID, true
}
