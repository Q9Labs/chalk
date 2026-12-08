package observability

import "net/http"

// RecordForbiddenReason tells the request log why the API refused with
// access.forbidden, as the registry's forbidden_reason. The first reason a
// request records wins, so a specific rule is not replaced by the generic one
// the error writer records for every refusal.
func RecordForbiddenReason(w http.ResponseWriter, reason string) {
	if recorder, ok := findFailureRecorder(w); ok {
		recorder.recordForbiddenReason(reason)
	}
}

func (r *responseRecorder) recordForbiddenReason(reason string) {
	if r.forbidden == "" {
		r.forbidden = reason
	}
}
