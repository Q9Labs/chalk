package recorderworker

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func processCertificate(t *testing.T) string {
	t.Helper()
	worker, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), URIs: []*url.URL{{Scheme: "spiffe", Host: "chalk.test", Path: "/environment/test/capture/" + worker.String()}}}
	certificate, err := x509.CreateCertificate(rand.Reader, template, template, key.Public(), key)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "worker.crt")
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certificate}), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// processControl answers the process route with one handler per request, and every other route with after.
func processControl(t *testing.T, after http.HandlerFunc, answers ...func(http.ResponseWriter, recorderprotocol.ProcessRequest)) *ControlPlaneClient {
	t.Helper()
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		if request.URL.Path != recorderprotocol.RouteProcess.Path() {
			after(w, request)
			return
		}
		if header := request.Header.Get(recorderprotocol.ProcessHeader); header != "" {
			t.Errorf("a registration names process %q before it has one", header)
		}
		var body recorderprotocol.ProcessRequest
		if err := json.NewDecoder(request.Body).Decode(&body); err != nil || len(answers) == 0 {
			t.Errorf("unexpected registration %+v: %v", body, err)
			w.WriteHeader(http.StatusTeapot)
			return
		}
		answer := answers[0]
		answers = answers[1:]
		answer(w, body)
	}))
	t.Cleanup(server.Close)
	base, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	client, err := NewControlPlaneClientWithURLAndUploader(base, server.Client(), server.Client())
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func processAnswer(t *testing.T, w http.ResponseWriter, response recorderprotocol.ProcessResponse) {
	t.Helper()
	if err := json.NewEncoder(w).Encode(response); err != nil {
		t.Error(err)
	}
}

func TestARecorderRegistersThroughRefusalsAndLostAnswersAndEndsWhenReplaced(t *testing.T) {
	t.Parallel()
	var process string
	control := processControl(t, func(w http.ResponseWriter, request *http.Request) {
		if got := request.Header.Get(recorderprotocol.ProcessHeader); got != process {
			t.Errorf("request names process %q, want %q", got, process)
		}
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"error":{"code":"worker.process_replaced","message":"x"}}`))
	}, func(w http.ResponseWriter, body recorderprotocol.ProcessRequest) {
		if process = body.ProcessID; body.ProcessNumber != 0 {
			t.Errorf("first number = %d", body.ProcessNumber)
		}
		processAnswer(t, w, recorderprotocol.ProcessResponse{ProcessNumber: 7})
	}, func(w http.ResponseWriter, body recorderprotocol.ProcessRequest) {
		if body.ProcessID != process || body.ProcessNumber != 7 {
			t.Errorf("after the refusal = %+v", body)
		}
		w.WriteHeader(http.StatusBadGateway) // It registered, and the answer got lost.
	}, func(w http.ResponseWriter, body recorderprotocol.ProcessRequest) {
		if body.ProcessID != process || body.ProcessNumber != 7 {
			t.Errorf("the repeat must be the same request: %+v", body)
		}
		processAnswer(t, w, recorderprotocol.ProcessResponse{ProcessNumber: 8, Registered: true})
	})
	worker, err := TakeWorker(t.Context(), control, processCertificate(t))
	if err != nil {
		t.Fatal(err)
	}
	if worker.Err() != nil {
		t.Fatal("the worker ended before anything replaced it")
	}
	if _, err := control.ReportReadiness(t.Context(), WorkerReadiness{Reason: ReadinessReasonDraining}); !errors.Is(err, ErrControlPlaneFenced) {
		t.Fatalf("a replaced process = %v, want a fence", err)
	}
	if cause := context.Cause(worker); !errors.Is(cause, ErrProcessReplaced) {
		t.Fatalf("the worker context = %v, want ErrProcessReplaced", cause)
	}
}

func TestARecorderGoesOnWithoutARegistrationWhereThereIsNone(t *testing.T) {
	control := processControl(t, func(w http.ResponseWriter, request *http.Request) {
		if got := request.Header.Get(recorderprotocol.ProcessHeader); got != "" {
			t.Errorf("an unregistered process names itself %q", got)
		}
		w.WriteHeader(http.StatusNoContent)
	}, func(w http.ResponseWriter, _ recorderprotocol.ProcessRequest) { w.WriteHeader(http.StatusNotFound) })
	worker, err := TakeWorker(t.Context(), control, processCertificate(t))
	if err != nil || worker.Err() != nil {
		t.Fatalf("an API of an earlier release: %v", err)
	}
	if _, err := control.ClaimJob(t.Context(), mustProcessID(t), time.Minute); !errors.Is(err, ErrNoWork) {
		t.Fatal(err)
	}
}

func mustProcessID(t *testing.T) utilities.ID {
	t.Helper()
	id, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func TestARevokedWorkerStaysDownAtItsRegistration(t *testing.T) {
	control := processControl(t, nil, func(w http.ResponseWriter, _ recorderprotocol.ProcessRequest) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"code":"worker.revoked","message":"x"}}`))
	})
	if _, err := TakeWorker(t.Context(), control, processCertificate(t)); !IsWorkerRevoked(err) {
		t.Fatalf("a revoked worker = %v", err)
	}
}

// The lock belongs to one worker, so two workers on one host do not wait for each other, and a stop ends the wait.
func TestARecorderWaitsOnlyForItsOwnWorkersLock(t *testing.T) {
	name, err := processLockName(processCertificate(t))
	if err != nil {
		t.Fatal(err)
	}
	other, err := processLockName(processCertificate(t))
	if err != nil || other == name {
		t.Fatalf("lock names %q and %q: %v", name, other, err)
	}
	if err := waitForHostLock(t.Context(), name); err != nil {
		t.Fatal(err)
	}
	if err := waitForHostLock(t.Context(), other); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 600*time.Millisecond)
	defer cancel()
	if err := waitForHostLock(ctx, name); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("a held lock = %v, want to wait until stopped", err)
	}
}
