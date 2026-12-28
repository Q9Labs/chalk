package httpapi

import (
	"crypto/sha256"
	"crypto/subtle"
	"net/http"
)

// operatorReadAuthorized reports whether the request carries the operator read token whose SHA-256 is expected.
func operatorReadAuthorized(r *http.Request, expected []byte) bool {
	token, ok := bearerToken(r.Header.Get("Authorization"))
	return ok && operatorTokenMatches(token, expected)
}

// operatorTokenMatches reports whether token is the one whose SHA-256 is expected. No expected hash accepts no token.
// Comparing hashes of equal length keeps the comparison constant time whatever the token looks like.
func operatorTokenMatches(token string, expected []byte) bool {
	if len(expected) != sha256.Size {
		return false
	}
	actual := sha256.Sum256([]byte(token))
	return subtle.ConstantTimeCompare(actual[:], expected) == 1
}
