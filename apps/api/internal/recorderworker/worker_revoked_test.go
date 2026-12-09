package recorderworker

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
)

func TestWorkerRevokedIsOnlyTheControlPlanesPermanentRefusal(t *testing.T) {
	revoked := HTTPError{Status: http.StatusUnauthorized, Code: recorderprotocol.CodeWorkerRevoked, Terminal: true}
	cases := map[string]struct {
		err  error
		want bool
	}{
		"revoked":                    {revoked, true},
		"revoked inside a join":      {errors.Join(readinessFailure("open recorder worker admission", revoked), errors.New("close")), true},
		"plain 401":                  {HTTPError{Status: http.StatusUnauthorized, Code: recorderprotocol.CodeWorkerUnauthorized, Terminal: true}, false},
		"401 without a code":         {HTTPError{Status: http.StatusUnauthorized, Terminal: true}, false},
		"revoked code, wrong status": {HTTPError{Status: http.StatusForbidden, Code: recorderprotocol.CodeWorkerRevoked, Terminal: true}, false},
		"server error":               {HTTPError{Status: http.StatusServiceUnavailable, Retryable: true}, false},
		"transport":                  {TransportError{Err: errors.New("connection refused")}, false},
	}
	for name, tc := range cases {
		if got := IsWorkerRevoked(tc.err); got != tc.want {
			t.Errorf("%s: IsWorkerRevoked = %v, want %v", name, got, tc.want)
		}
	}
}

func TestReadinessSurfacesARevokedWorkerAtOpenAndAtRefresh(t *testing.T) {
	revoked := HTTPError{Status: http.StatusUnauthorized, Code: recorderprotocol.CodeWorkerRevoked, Terminal: true}
	for name, failing := range map[string]map[int]error{
		"admission open": {1: revoked},
		"refresh":        {2: revoked},
	} {
		err, _ := runReadinessThroughOutage(t, failing, 100)
		if !errors.Is(err, ErrReadinessFailure) || !IsWorkerRevoked(err) {
			t.Errorf("%s: want a readiness failure that is revoked, got %v", name, err)
		}
	}
}

func TestReadinessKeepsRestartingForEveryOtherRefusal(t *testing.T) {
	for name, cause := range map[string]error{
		"unauthorized": HTTPError{Status: http.StatusUnauthorized, Code: recorderprotocol.CodeWorkerUnauthorized, Terminal: true},
		"unavailable":  HTTPError{Status: http.StatusServiceUnavailable, Retryable: true},
	} {
		err, _ := runReadinessThroughOutage(t, map[int]error{1: cause}, 100)
		if !errors.Is(err, ErrReadinessFailure) {
			t.Errorf("%s: want a readiness failure, got %v", name, err)
		}
		if IsWorkerRevoked(err) {
			t.Errorf("%s: must not be revoked, so the worker still exits 1 and restarts", name)
		}
	}
}

// The worker units must stop restarting on exactly the status the binaries exit with when revoked.
func TestWorkerUnitsStayDownOnTheRevokedExitStatus(t *testing.T) {
	want := fmt.Sprintf("RestartPreventExitStatus=%d", ExitWorkerRevoked)
	for _, unit := range []string{
		"infrastructure/recorder/images/cpu/systemd/chalk-recorder-capture.service",
		"infrastructure/recorder/images/cpu/systemd/chalk-recorder-render.service",
		"infrastructure/sfu/chalk-recorder-capture.container.in",
	} {
		data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", unit))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(data), "\n"+want+"\n") {
			t.Errorf("%s lacks %s", unit, want)
		}
	}
}
