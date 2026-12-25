//go:build unix

package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
	"github.com/q9labs/chalk/apps/api/internal/recorderworker"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// awayAPI is a control plane that is away until it serves. It registers the worker's process, answers readiness and has no work.
type awayAPI struct {
	address, certificate, key string
	refusal                   string

	mu     sync.Mutex
	routes []string
	// process is the one that registered, and opener the one that opened admission.
	process, opener string

	ready  bool
	opened chan struct{}
}

func newAwayAPI(t *testing.T) *awayAPI {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	private, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	worker, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		URIs:         []*url.URL{{Scheme: "spiffe", Host: "chalk.test", Path: "/environment/test/capture/" + worker.String()}},
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "localhost"}, DNSNames: []string{"localhost"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &private.PublicKey, private)
	if err != nil {
		t.Fatal(err)
	}
	pkcs8, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		t.Fatal(err)
	}
	api := &awayAPI{address: address, certificate: filepath.Join(t.TempDir(), "tls.crt"), key: filepath.Join(t.TempDir(), "tls.key"), opened: make(chan struct{})}
	for path, block := range map[string]*pem.Block{api.certificate: {Type: "CERTIFICATE", Bytes: der}, api.key: {Type: "PRIVATE KEY", Bytes: pkcs8}} {
		if err := os.WriteFile(path, pem.EncodeToMemory(block), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return api
}

func (api *awayAPI) serve(t *testing.T) {
	t.Helper()
	server := &http.Server{Addr: api.address, Handler: api, ReadHeaderTimeout: time.Second, TLSConfig: &tls.Config{MinVersion: tls.VersionTLS13, ClientAuth: tls.RequireAnyClientCert}}
	go func() {
		if err := server.ListenAndServeTLS(api.certificate, api.key); !errors.Is(err, http.ErrServerClosed) {
			t.Errorf("serve: %v", err)
		}
	}()
	t.Cleanup(func() { _ = server.Close() })
}

func (api *awayAPI) ServeHTTP(w http.ResponseWriter, request *http.Request) {
	if api.refusal != "" {
		w.WriteHeader(http.StatusUnauthorized)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"code": api.refusal}})
		return
	}
	if request.URL.Path == recorderprotocol.RouteProcess.Path() {
		var process recorderprotocol.ProcessRequest
		if err := json.NewDecoder(request.Body).Decode(&process); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		api.mu.Lock()
		api.process = process.ProcessID
		api.mu.Unlock()
		_ = json.NewEncoder(w).Encode(recorderprotocol.ProcessResponse{ProcessNumber: process.ProcessNumber + 1, Registered: true})
		return
	}
	if request.URL.Path != recorderprotocol.RoutePoolHealth.Path() {
		api.saw(request, false)
		w.WriteHeader(http.StatusNoContent)
		return
	}
	var report recorderprotocol.PoolHealthRequest
	if err := json.NewDecoder(request.Body).Decode(&report); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	api.saw(request, report.AdmissionOpen)
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_ = json.NewEncoder(w).Encode(recorderprotocol.PoolHealthResponse{
		Role: string(workeridentity.RoleCapture), AdmissionOpen: report.AdmissionOpen, ReadyCapacity: report.ReadyCapacity, Reason: report.Reason, ObservedAt: now, UpdatedAt: now,
	})
}

// saw keeps the order of the two answers the tests are about: where the logs go, and an open admission.
func (api *awayAPI) saw(request *http.Request, open bool) {
	route := request.URL.Path
	api.mu.Lock()
	defer api.mu.Unlock()
	if route == recorderprotocol.RouteTelemetry.Path() {
		api.routes = append(api.routes, route)
	}
	if open {
		if api.routes = append(api.routes, route); !api.ready {
			api.ready, api.opener = true, request.Header.Get(recorderprotocol.ProcessHeader)
			close(api.opened)
		}
	}
}

func startWorker(t *testing.T, api *awayAPI) <-chan error {
	t.Helper()
	t.Setenv("CHALK_RECORDER_OTLP_ENDPOINT", "")
	ended := make(chan error, 1)
	go func() {
		ended <- runWorker("test", "https://"+api.address, api.certificate, api.key, api.certificate, "localhost", "", "", "", "")
	}()
	return ended
}

// The API was away for 400 s while two call servers' recorders exited and started again every few seconds, which a release
// read as "not running". The worker now stays up through the outage and is ready once the API is back.
func TestAWorkerThatStartsWhileTheAPIIsAwayWaitsForItAndIsReadyOnceItIsBack(t *testing.T) {
	api := newAwayAPI(t)
	ended := startWorker(t, api)
	select {
	case err := <-ended:
		t.Fatalf("the worker ended while the API was away: %v", err)
	case <-time.After(5 * time.Second):
	}
	api.serve(t)
	select {
	case err := <-ended:
		t.Fatalf("the worker ended once the API was back: %v", err)
	case <-time.After(20 * time.Second):
		t.Fatal("the worker was not ready within 20 s of the API's return")
	case <-api.opened:
	}
	api.mu.Lock()
	first, process, opener := api.routes[0], api.process, api.opener
	api.mu.Unlock()
	if first != recorderprotocol.RouteTelemetry.Path() {
		t.Errorf("the first thing after the outage was %s; want the question where the logs go, which is asked only once", first)
	}
	// Only Linux has the host lock a registration needs.
	if opener != process || runtime.GOOS == "linux" && process == "" {
		t.Errorf("admission was opened by process %q; want %q, the one that registered as the worker's only one", opener, process)
	}
	if err := syscall.Kill(os.Getpid(), syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if err := <-ended; !errors.Is(err, context.Canceled) {
		t.Errorf("the stopped worker returned %v", err)
	}
}

func TestAWorkerThatWaitsForTheAPIStopsWhenItIsToldTo(t *testing.T) {
	ended := startWorker(t, newAwayAPI(t))
	time.Sleep(time.Second)
	if err := syscall.Kill(os.Getpid(), syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-ended:
		if !errors.Is(err, context.Canceled) || errors.Is(err, recorderworker.ErrReadinessFailure) {
			t.Errorf("the stopped worker returned %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the waiting worker did not stop")
	}
}

func TestAWorkerRevokedDuringTheOutageEndsAsRevoked(t *testing.T) {
	api := newAwayAPI(t)
	api.refusal = recorderprotocol.CodeWorkerRevoked
	ended := startWorker(t, api)
	time.Sleep(time.Second)
	api.serve(t)
	select {
	case err := <-ended:
		if !recorderworker.IsWorkerRevoked(err) {
			t.Errorf("the worker returned %v; want the revocation that keeps it down", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("the revoked worker still runs")
	}
}
