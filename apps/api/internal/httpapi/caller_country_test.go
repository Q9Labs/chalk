package httpapi

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// A guest's request carries the edge's country to placement; an unknown or Tor country carries none.
func TestCallerCountryKeepsTheEdgesCountryCode(t *testing.T) {
	for header, want := range map[string]string{"SA": "SA", "PK": "PK", "": "", "T1": "", "sa": "", "SAU": ""} {
		var got string
		handler := callerCountry(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			got = mediaplane.CallerCountry(r.Context())
		}))
		request := httptest.NewRequest(http.MethodPost, "/v1/public/space-invite-arrivals", nil)
		if header != "" {
			request.Header.Set("CF-IPCountry", header)
		}
		handler.ServeHTTP(httptest.NewRecorder(), request)
		if got != want {
			t.Errorf("CF-IPCountry %q gave %q, want %q", header, got, want)
		}
	}
}

// A route the person's device calls marks the request as theirs even when the edge does not know the
// country, so a first join of unknown country settles a provisional placement where it is. A request
// that skips the middleware, a Tenant's server's, carries no mark.
func TestCallerCountryMarksTheDevicesRequest(t *testing.T) {
	var onDevice bool
	handler := callerCountry(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		onDevice = mediaplane.CallerOnDevice(r.Context())
	}))
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/v1/public/space-invite-arrivals", nil))
	if !onDevice {
		t.Error("a device request without CF-IPCountry was not marked as the device's")
	}
	if mediaplane.CallerOnDevice(httptest.NewRequest(http.MethodPost, "/v1/tenants/t/spaces/s/episodes", nil).Context()) {
		t.Error("a request without the middleware was marked as a device's")
	}
}
