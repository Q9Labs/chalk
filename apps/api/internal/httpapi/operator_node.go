package httpapi

import (
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

const (
	operatorNodeHeader  = "X-Chalk-Operator-Node"
	operatorTokenHeader = "X-Chalk-Operator-Token"
)

// operatorNode lets an operator start an Episode on one named Chalk SFU node, so a proof call can check that node while
// others are emptier or nearer. The request keeps its own Tenant credential in Authorization, which decides whose Episode it
// starts, and brings the operator token beside it. A node named without a valid token is refused, never ignored: a proof must
// not pass on another node. The headers are left out of the public contract, and CORS allows neither, so no browser sends them.
func operatorNode(tokenSHA256 []byte) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			node := r.Header.Get(operatorNodeHeader)
			if node == "" {
				next.ServeHTTP(w, r)
				return
			}
			if !operatorTokenMatches(r.Header.Get(operatorTokenHeader), tokenSHA256) {
				writeError(w, http.StatusForbidden, apiErrorForbidden.Code, "Naming a media node needs the operator token")
				return
			}
			if !mediaplane.ValidNodeID(node) {
				writeError(w, http.StatusBadRequest, apiErrorInvalidRequest.Code, "The media node name is invalid")
				return
			}
			next.ServeHTTP(w, r.WithContext(mediaplane.WithOperatorNode(r.Context(), node)))
		})
	}
}
