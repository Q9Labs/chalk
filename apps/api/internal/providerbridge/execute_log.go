package providerbridge

import (
	"time"

	"github.com/q9labs/chalk/apps/api/internal/provideroperations"
)

// executeLogAttrs are the fields of the one line logged per executed operation. A failed operation also carries
// its error text so a prepare failure and an unavailable bridge can be told apart; the text never holds the provider payload.
func executeLogAttrs(input provideroperations.OperationInput, outcome, errorCode string, err error, startedAt time.Time) []any {
	attrs := []any{"operation_id", input.OperationID, "effect", input.Effect, "stage", "execute", "outcome", outcome, "error_code", errorCode, "duration_ms", time.Since(startedAt).Milliseconds()}
	if err != nil {
		attrs = append(attrs, "error", err.Error())
	}
	return attrs
}
