package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

type RecorderWorkerVerifier interface {
	Verify(request *http.Request) (workeridentity.Identity, error)
}

type recorderWorkerIdentityContextKey struct{}

func requireRecorderWorker(verifier RecorderWorkerVerifier, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		identity, err := verifier.Verify(request)
		if err != nil {
			if errors.Is(err, recorderfleet.ErrAdmissionClosed) {
				writeError(w, http.StatusLocked, recorderprotocol.CodeWorkerAdmissionClosed, "Worker admission is closed")
				return
			}
			reason, refusal := recorderWorkerRejection(identity, err)
			logRecorderWorkerRejected(request, identity, reason, refusal.Code)
			writeAPIError(w, refusal)
			return
		}

		ctx := context.WithValue(request.Context(), recorderWorkerIdentityContextKey{}, identity)
		next.ServeHTTP(w, request.WithContext(ctx))
	})
}

// recorderWorkerRejection names why a worker was refused and the answer it receives. Only a binding marked
// revoked is permanent, so it alone tells the worker to stay down. A node not bound yet (its bootstrap has not
// activated) or with stale readiness at claim gets worker.unauthorized and keeps retrying. When the check itself
// failed, as in a database error, nothing is known about the worker, so it gets a 503: it repeats the request and
// keeps the recording it holds.
func recorderWorkerRejection(identity workeridentity.Identity, err error) (reason string, refusal APIError) {
	refused := func(code string) APIError {
		return APIError{Status: http.StatusUnauthorized, Code: code, Message: "Worker authentication required"}
	}
	switch {
	case errors.Is(err, recorderfleet.ErrNodeRevoked):
		return "node_revoked", refused(recorderprotocol.CodeWorkerRevoked)
	case errors.Is(err, recorderfleet.ErrProcessReplaced):
		return "process_replaced", APIError{Status: http.StatusConflict, Code: recorderprotocol.CodeProcessReplaced, Message: "Another recorder process took over this worker"}
	case errors.Is(err, recorderfleet.ErrNodeNotFound):
		return "node_not_found", refused(recorderprotocol.CodeWorkerUnauthorized)
	case errors.Is(err, workeridentity.ErrInvalidIdentity):
		return "invalid_identity", refused(recorderprotocol.CodeWorkerUnauthorized)
	case errors.Is(err, recorderfleet.ErrRoleFence):
		return "role_fence", refused(recorderprotocol.CodeWorkerUnauthorized)
	case errors.Is(err, workeridentity.ErrUnverifiedPeer) && identity.WorkerID.IsZero():
		return "unverified_peer", refused(recorderprotocol.CodeWorkerUnauthorized)
	case errors.Is(err, workeridentity.ErrUnverifiedPeer):
		return "authorization_failed", apiErrorServiceUnavailable
	default:
		return "verifier_error", apiErrorServiceUnavailable
	}
}

// logRecorderWorkerRejected records which worker was refused and why. The identity is empty when the
// certificate itself failed verification. Neither the certificate nor the error text is logged.
func logRecorderWorkerRejected(request *http.Request, identity workeridentity.Identity, reason, code string) {
	attrs := []any{"event", "recorder.worker.rejected", "reason", reason, "code", code, "method", request.Method, "route", request.URL.Path}
	if !identity.WorkerID.IsZero() {
		attrs = append(attrs, "worker", identity.WorkerID.String(), "role", string(identity.Role))
	}
	observability.RequestLogger(request.Context()).WarnContext(request.Context(), "recorder worker rejected", attrs...)
}

func recorderWorkerIdentity(ctx context.Context) (workeridentity.Identity, bool) {
	identity, ok := ctx.Value(recorderWorkerIdentityContextKey{}).(workeridentity.Identity)
	return identity, ok
}
