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
			reason, code := recorderWorkerRejection(identity, err)
			logRecorderWorkerRejected(request, identity, reason, code)
			writeError(w, http.StatusUnauthorized, code, "Worker authentication required")
			return
		}

		ctx := context.WithValue(request.Context(), recorderWorkerIdentityContextKey{}, identity)
		next.ServeHTTP(w, request.WithContext(ctx))
	})
}

// recorderWorkerRejection names why a worker was refused and the code it receives. Only an unbound
// node (revoked or never registered) is revoked: that is the one cause a restart cannot fix, so it is
// the only one that tells the worker to stay down. Every other cause, including a database error
// during authorization, stays worker.unauthorized and the worker keeps retrying.
func recorderWorkerRejection(identity workeridentity.Identity, err error) (reason, code string) {
	switch {
	case errors.Is(err, recorderfleet.ErrNodeNotFound):
		return "node_not_found", recorderprotocol.CodeWorkerRevoked
	case errors.Is(err, recorderfleet.ErrNodeEvidencePending):
		return "claim_not_ready", recorderprotocol.CodeWorkerUnauthorized
	case errors.Is(err, workeridentity.ErrInvalidIdentity):
		return "invalid_identity", recorderprotocol.CodeWorkerUnauthorized
	case errors.Is(err, recorderfleet.ErrRoleFence):
		return "role_fence", recorderprotocol.CodeWorkerUnauthorized
	case errors.Is(err, workeridentity.ErrUnverifiedPeer) && identity.WorkerID.IsZero():
		return "unverified_peer", recorderprotocol.CodeWorkerUnauthorized
	case errors.Is(err, workeridentity.ErrUnverifiedPeer):
		return "authorization_failed", recorderprotocol.CodeWorkerUnauthorized
	default:
		return "verifier_error", recorderprotocol.CodeWorkerUnauthorized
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
