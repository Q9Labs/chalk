package recorderworker

import (
	"errors"
	"fmt"
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
)

// ExitWorkerRevoked is the process exit status of a worker the control plane no longer recognizes
// (EX_CONFIG). The worker units list it in RestartPreventExitStatus so systemd leaves the worker
// stopped; any other failure still exits 1 and restarts.
const ExitWorkerRevoked = 78

// IsWorkerRevoked reports whether err carries the control plane's permanent refusal of this worker's
// identity, as opposed to a transient failure that a restart can outlast.
func IsWorkerRevoked(err error) bool {
	var httpErr HTTPError
	return errors.As(err, &httpErr) && httpErr.Status == http.StatusUnauthorized && httpErr.Code == recorderprotocol.CodeWorkerRevoked
}

// HTTPError classifies an HTTP response without retaining its body. The
// control plane uses 409/412 as fences, other 4xx responses as terminal, and
// 429/5xx responses as retryable.
type HTTPError struct {
	Status int
	// Code is the API error code from the response body, empty when absent or not a bounded identifier.
	Code      string
	Retryable bool
	Fenced    bool
	Terminal  bool
}

func (e HTTPError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("recorder control-plane request failed with HTTP status %d code %s", e.Status, e.Code)
	}
	return fmt.Sprintf("recorder control-plane request failed with HTTP status %d", e.Status)
}

func (e HTTPError) Is(target error) bool {
	switch target {
	case ErrControlPlaneRetryable:
		return e.Retryable
	case ErrControlPlaneFenced:
		return e.Fenced
	case ErrControlPlaneTerminal:
		return e.Terminal
	default:
		return false
	}
}

// TransportError intentionally does not include the underlying error in its
// text. It can still be inspected with errors.Is and is always retryable.
type TransportError struct{ Err error }

func (e TransportError) Error() string { return "recorder control-plane transport failed" }

func (e TransportError) Unwrap() error { return e.Err }

func (e TransportError) Is(target error) bool { return target == ErrControlPlaneRetryable }

// ProtocolError means the worker and the API disagree on the wire contract. Its text names a
// bounded class and, when the worker's own check failed, which check. It never includes the
// wrapped error's text, which can quote response bytes; errors.Is and errors.As still see it.
type ProtocolError struct{ Err error }

// protocolCheck names one fixed check the worker makes on a control-plane response. Only
// literal sentences become checks, so its text is safe to put in a failure detail.
type protocolCheck string

func (c protocolCheck) Error() string { return string(c) }

var (
	errMalformedResponse   = errors.New("response body malformed")
	errRequestNotEncodable = errors.New("request not encodable")
	errResponseRejected    = errors.New("response content rejected")
)

func (e ProtocolError) Error() string {
	var check protocolCheck
	switch {
	case errors.Is(e.Err, errMalformedResponse):
		return ErrControlPlaneProtocol.Error() + ": " + errMalformedResponse.Error()
	case errors.Is(e.Err, errRequestNotEncodable):
		return ErrControlPlaneProtocol.Error() + ": " + errRequestNotEncodable.Error()
	case errors.As(e.Err, &check):
		return ErrControlPlaneProtocol.Error() + ": " + errResponseRejected.Error() + ": " + string(check)
	default:
		return ErrControlPlaneProtocol.Error() + ": " + errResponseRejected.Error()
	}
}

func (e ProtocolError) Unwrap() error { return errors.Join(ErrControlPlaneProtocol, e.Err) }

type NoWorkError struct{}

func (NoWorkError) Error() string { return ErrNoWork.Error() }

func (NoWorkError) Is(target error) bool { return target == ErrNoWork }

// NoChangeError is an answer without a newer plan. Untimed is that of captureplan.Change.
type NoChangeError struct{ Untimed bool }

func (NoChangeError) Error() string { return ErrNoChange.Error() }

func (NoChangeError) Is(target error) bool { return target == ErrNoChange }
