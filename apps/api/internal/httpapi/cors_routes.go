package httpapi

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

// corsParticipantRoutes matches every tenant-free route that takes a participant
// sync credential. Those routes answer CORS for the credential's Tenant, so the
// set comes from the route contracts rather than a hand-kept path list.
func corsParticipantRoutes(contracts []APIRouteContract) *chi.Mux {
	routes := chi.NewRouter()
	for _, contract := range contracts {
		if contract.Auth == APIAuthParticipantSync {
			routes.Method(contract.Method, contract.Path, http.NotFoundHandler())
		}
	}
	return routes
}

func isParticipantCORSRoute(routes *chi.Mux, r *http.Request) bool {
	// Match on the escaped path, as chi routes the request: a file ID may hold an escaped slash.
	path := r.URL.RawPath
	if path == "" {
		path = r.URL.Path
	}
	return routes != nil && routes.Match(chi.NewRouteContext(), corsRequestMethod(r), path)
}

// credentialFreeCORSRoutes answer any origin, without credentials. They return no
// caller data, and an embedding page asks them before it holds any credential, so
// there is no Tenant to check the origin against.
var credentialFreeCORSRoutes = map[string]struct{}{
	http.MethodGet + " /v1/whiteboard/files/availability": {},
}

func isCredentialFreeCORSRoute(r *http.Request) bool {
	_, ok := credentialFreeCORSRoutes[corsRequestMethod(r)+" "+r.URL.Path]
	return ok
}

// corsRequestMethod is the method the request is for: a preflight names it.
func corsRequestMethod(r *http.Request) string {
	if method := r.Header.Get("Access-Control-Request-Method"); r.Method == http.MethodOptions && method != "" {
		return method
	}
	return r.Method
}
