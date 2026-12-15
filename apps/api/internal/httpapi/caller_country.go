package httpapi

import (
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// callerCountry marks a request from a person's own device and keeps the edge's country code for
// it, so a call it starts or first joins is placed on a node near them. A Tenant's server calls
// from wherever it is hosted, so only routes the person's device calls carry it: the public invite
// routes and the SFU signaling routes. An unknown or Tor country is kept as empty.
func callerCountry(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		country := r.Header.Get("CF-IPCountry")
		if !countryCode.MatchString(country) {
			country = ""
		}
		next.ServeHTTP(w, r.WithContext(mediaplane.WithCallerCountry(r.Context(), country)))
	})
}
