package recorderworker

import (
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"sync/atomic"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

const (
	processLockRetry       = 250 * time.Millisecond
	processRegisterTimeout = 10 * time.Second
	processRegisterRetry   = time.Second
	processLogInterval     = time.Minute
)

// ErrProcessReplaced ends a process whose worker now works through another one.
var ErrProcessReplaced = errors.New("another recorder process took over this worker")

var (
	errHostLockHeld        = errors.New("another process holds the host lock")
	errHostLockUnsupported = errors.New("this system has no host lock")
)

// recorderProcess is the registration a ControlPlaneClient sends with its requests, empty until TakeWorker made one.
type recorderProcess struct {
	registered atomic.Pointer[registeredProcess]
}

type registeredProcess struct {
	id       string
	replaced context.CancelCauseFunc
}

func (p *recorderProcess) mark(header http.Header) {
	if registered := p.registered.Load(); registered != nil {
		header.Set(recorderprotocol.ProcessHeader, registered.id)
	}
}

// observe ends the process when any answer says that another one took over its worker.
func (p *recorderProcess) observe(err error) error {
	var httpErr HTTPError
	if registered := p.registered.Load(); registered != nil && errors.As(err, &httpErr) && httpErr.Code == recorderprotocol.CodeProcessReplaced {
		registered.replaced(ErrProcessReplaced)
	}
	return err
}

// TakeWorker makes this process the only one of its worker. It first takes a lock that the kernel frees when the process
// that holds it is dead, however it died, so the captures it then asks the control plane to end belong to nobody. While
// another process holds the lock it waits and says so. The lock stays until this process ends.
//
// The returned context ends with ErrProcessReplaced when another process registers. A worker without a registration, on a
// machine of its own or with an API of an earlier release, goes on as before: its captures wait for their leases to run out.
func TakeWorker(ctx context.Context, control *ControlPlaneClient, certificateFile string) (context.Context, error) {
	name, err := processLockName(certificateFile)
	if err != nil {
		return nil, err
	}
	switch err := waitForHostLock(ctx, name); {
	case ctx.Err() != nil:
		return nil, ctx.Err()
	case errors.Is(err, errHostLockUnsupported):
		return ctx, nil
	case err != nil:
		// Without the lock nothing proves that the process before this one is dead, so its leases stay untouched.
		slog.ErrorContext(ctx, "recorder host lock failed; the worker goes on without a registration", "event", "recorder_process.unregistered", "reason", "host_lock_failed", "error", err)
		return ctx, nil
	}
	processID, err := utilities.NewID()
	if err != nil {
		return nil, fmt.Errorf("create recorder process id: %w", err)
	}
	response, err := control.registerProcess(ctx, processID)
	var httpErr HTTPError
	if errors.As(err, &httpErr) && httpErr.Status == http.StatusNotFound {
		slog.InfoContext(ctx, "the control plane keeps no registration for this worker", "event", "recorder_process.unregistered", "reason", "not_supported")
		return ctx, nil
	}
	if err != nil {
		return nil, fmt.Errorf("register recorder process: %w", err)
	}
	processCtx, replaced := context.WithCancelCause(ctx)
	control.process.registered.Store(&registeredProcess{id: processID.String(), replaced: replaced})
	slog.InfoContext(ctx, "recorder process registered", "event", "recorder_process.registered", "process", processID.String(),
		"process_number", response.ProcessNumber, "ended_captures", response.EndedCaptures)
	return processCtx, nil
}

func waitForHostLock(ctx context.Context, name string) error {
	var since, logged time.Time
	for {
		err := takeHostLock(name)
		if !errors.Is(err, errHostLockHeld) {
			return err
		}
		if now := time.Now(); logged.IsZero() || now.Sub(logged) >= processLogInterval {
			if since.IsZero() {
				since = now
			}
			slog.WarnContext(ctx, "recorder waits: another recorder process of this worker still runs on this host", "event", "recorder_process.waiting", "waited_seconds", int(now.Sub(since).Seconds()))
			logged = now
		}
		if err := waitForCaptureDaemon(ctx, processLockRetry); err != nil {
			return err
		}
	}
}

// registerProcess repeats until the control plane gives a definite answer. A repeat after a lost answer is safe, because
// the process ID stays the same. A refused one carries the number another process took meanwhile.
func (c *ControlPlaneClient) registerProcess(ctx context.Context, processID utilities.ID) (recorderprotocol.ProcessResponse, error) {
	var number int64
	var logged time.Time
	for {
		response, err := c.postProcess(ctx, recorderprotocol.ProcessRequest{ProcessID: processID.String(), ProcessNumber: number})
		if err == nil {
			if response.Registered {
				return response, nil
			}
			if response.ProcessNumber == number {
				return response, ProtocolError{Err: protocolCheck("process number refused although it is current")}
			}
			number = response.ProcessNumber
			continue
		}
		if ctx.Err() != nil || !errors.Is(err, ErrControlPlaneRetryable) {
			return response, errors.Join(ctx.Err(), err)
		}
		if time.Since(logged) >= processLogInterval {
			slog.WarnContext(ctx, "recorder process registration failed; trying again", "event", "recorder_process.register_retry", "error", err)
			logged = time.Now()
		}
		if err := waitForCaptureDaemon(ctx, processRegisterRetry); err != nil {
			return response, err
		}
	}
}

func (c *ControlPlaneClient) postProcess(ctx context.Context, payload recorderprotocol.ProcessRequest) (recorderprotocol.ProcessResponse, error) {
	ctx, cancel := context.WithTimeout(ctx, processRegisterTimeout)
	defer cancel()
	var response recorderprotocol.ProcessResponse
	body, _, err := c.do(ctx, http.MethodPost, recorderprotocol.RouteProcess.Path(), payload, ControlPlaneResponseLimit)
	if err != nil {
		return response, err
	}
	if err := decodeBoundedJSON(body, &response, ControlPlaneResponseLimit); err != nil {
		return response, ProtocolError{Err: err}
	}
	return response, nil
}

// processLockName is one lock per worker. A renewed certificate names the same worker.
func processLockName(certificateFile string) (string, error) {
	data, err := os.ReadFile(certificateFile)
	if err != nil {
		return "", fmt.Errorf("read recorder worker certificate: %w", err)
	}
	block, _ := pem.Decode(data)
	if block == nil {
		return "", errors.New("recorder worker certificate is not PEM")
	}
	certificate, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return "", fmt.Errorf("parse recorder worker certificate: %w", err)
	}
	if len(certificate.URIs) != 1 {
		return "", errors.New("recorder worker certificate must name one worker")
	}
	digest := sha256.Sum256([]byte(certificate.URIs[0].String()))
	return "chalk-recorder-capture/" + hex.EncodeToString(digest[:16]), nil
}
