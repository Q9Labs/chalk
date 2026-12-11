package httpapi

import (
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// callerCountry keeps the edge's country code for a guest's own request, so a call it starts is
// placed on a node near them. A Tenant's server calls from wherever it is hosted, so only these
// routes, which the guest's device calls, carry it.
func callerCountry(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if country := r.Header.Get("CF-IPCountry"); countryCode.MatchString(country) {
			r = r.WithContext(mediaplane.WithCallerCountry(r.Context(), country))
		}
		next.ServeHTTP(w, r)
	})
}
