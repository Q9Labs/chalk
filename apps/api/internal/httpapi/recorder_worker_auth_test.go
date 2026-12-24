package httpapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

type stubRecorderWorkerVerifier struct {
	identity workeridentity.Identity
	err      error
}

func (v stubRecorderWorkerVerifier) Verify(*http.Request) (workeridentity.Identity, error) {
	return v.identity, v.err
}

func rejectRecorderWorker(t *testing.T, verifier stubRecorderWorkerVerifier) (*httptest.ResponseRecorder, string) {
	t.Helper()
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	handler := requireRecorderWorker(verifier, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Fatal("a rejected worker reached the handler")
	}))
	request := httptest.NewRequest(http.MethodPost, recorderprotocol.RoutePoolHealth.Path(), strings.NewReader("secret-body"))
	request.Header.Set("Authorization", "Bearer super-secret-token")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	return recorder, logs.String()
}

func TestRecorderWorkerRejectionNamesTheReasonAndWorkerWithoutCredentials(t *testing.T) {
	worker, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	identity := workeridentity.Identity{WorkerID: worker, Role: workeridentity.RoleCapture}
	cases := []struct {
		name       string
		verifier   stubRecorderWorkerVerifier
		wantStatus int
		wantCode   string
		wantReason string
		wantWorker bool
	}{
		{"revoked node", stubRecorderWorkerVerifier{identity, errors.Join(workeridentity.ErrUnverifiedPeer, recorderfleet.ErrNodeRevoked)}, http.StatusUnauthorized, recorderprotocol.CodeWorkerRevoked, "node_revoked", true},
		{"node not bound yet or readiness stale", stubRecorderWorkerVerifier{identity, errors.Join(workeridentity.ErrUnverifiedPeer, recorderfleet.ErrNodeNotFound)}, http.StatusUnauthorized, recorderprotocol.CodeWorkerUnauthorized, "node_not_found", true},
		{"authorizer outage", stubRecorderWorkerVerifier{identity, errors.Join(workeridentity.ErrUnverifiedPeer, errors.New("authorize recording fleet worker: connection reset"))}, http.StatusServiceUnavailable, "service.unavailable", "authorization_failed", true},
		{"unknown verifier error", stubRecorderWorkerVerifier{identity, errors.New("connection reset")}, http.StatusServiceUnavailable, "service.unavailable", "verifier_error", true},
		{"unverified certificate", stubRecorderWorkerVerifier{err: workeridentity.ErrUnverifiedPeer}, http.StatusUnauthorized, recorderprotocol.CodeWorkerUnauthorized, "unverified_peer", false},
		{"invalid identity", stubRecorderWorkerVerifier{err: workeridentity.ErrInvalidIdentity}, http.StatusUnauthorized, recorderprotocol.CodeWorkerUnauthorized, "invalid_identity", false},
	}
	for _, tc := range cases {
		recorder, logs := rejectRecorderWorker(t, tc.verifier)
		if recorder.Code != tc.wantStatus {
			t.Fatalf("%s: status %d, want %d", tc.name, recorder.Code, tc.wantStatus)
		}
		var body struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil || body.Error.Code != tc.wantCode {
			t.Errorf("%s: code %q (%v), want %q", tc.name, body.Error.Code, err, tc.wantCode)
		}
		if !strings.Contains(logs, fmt.Sprintf(`"reason":%q`, tc.wantReason)) {
			t.Errorf("%s: log lacks reason %q: %s", tc.name, tc.wantReason, logs)
		}
		if has := strings.Contains(logs, worker.String()); has != tc.wantWorker {
			t.Errorf("%s: worker id logged = %v, want %v: %s", tc.name, has, tc.wantWorker, logs)
		}
		for _, secret := range []string{"super-secret-token", "secret-body", "connection reset"} {
			if strings.Contains(logs, secret) {
				t.Errorf("%s: log leaks %q: %s", tc.name, secret, logs)
			}
		}
	}
}

func TestRecorderWorkerAdmissionClosedIsNotARejection(t *testing.T) {
	recorder, logs := rejectRecorderWorker(t, stubRecorderWorkerVerifier{err: recorderfleet.ErrAdmissionClosed})
	if recorder.Code != http.StatusLocked || logs != "" {
		t.Fatalf("status %d logs %q, want 423 and no rejection log", recorder.Code, logs)
	}
}
