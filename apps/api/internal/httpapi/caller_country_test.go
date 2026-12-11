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
