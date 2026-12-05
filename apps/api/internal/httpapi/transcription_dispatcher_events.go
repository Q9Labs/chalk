package httpapi

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"regexp"
	"slices"

	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// The transcription dispatcher logs to CloudWatch only, so before these lines a failed Transcript had no
// reason in the log store. The API writes one line for each failure the dispatcher reports, after the
// report committed, and relays the dispatcher's own failure events through an allowlist.

var (
	dispatcherCode   = regexp.MustCompile(`^[a-z][a-z0-9_.]{0,95}$`)
	dispatcherWord   = regexp.MustCompile(`^(?:[a-z][a-z0-9_]{0,63}|[0-9]{1,6})$`)
	dispatcherPhrase = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9 _-]{0,95}$`)
	dispatcherPath   = regexp.MustCompile(`^\$[A-Za-z0-9_.\[\]]{0,127}$`)
	dispatcherID     = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
)

// logTranscriptJobFailure says why a transcription job failed and whether the failure was its last. A
// dispatcher that hands work back before its deadline (timeout_reserve) has not failed, unless that spent the
// job's last attempt.
func logTranscriptJobFailure(ctx context.Context, stage string, job transcripts.Job) {
	terminal := job.State == transcripts.JobStateDeadLetter
	if job.ErrorCode == "timeout_reserve" && !terminal {
		return
	}
	code := job.ErrorCode
	if !dispatcherCode.MatchString(code) {
		code = "invalid_code"
	}
	attrs := []any{"event", "transcription.job_failed", "stage", stage, "job_id", job.ID.String(), "tenant_id", job.TenantID.String()}
	for _, id := range []struct {
		key   string
		value utilities.ID
	}{{"recording_id", job.RecordingID}, {"episode_id", job.EpisodeID}, {"transcript_id", job.TranscriptID}} {
		if !id.value.IsZero() {
			attrs = append(attrs, id.key, id.value.String())
		}
	}
	attrs = append(attrs, "error_code", code, "attempt", job.Attempt, "attempt_limit", job.AttemptLimit, "terminal", terminal)
	observability.RequestLogger(ctx).WarnContext(ctx, "transcription job failed", attrs...)
}

type dispatcherField int

const (
	fieldCode dispatcherField = iota
	fieldWord
	fieldPhrase
	fieldPath
	fieldID
	fieldCount
	fieldStatus
	fieldBool
)

// dispatcherEvents is every event the dispatcher may relay and the fields each may carry. A field outside
// its list or its shape is dropped and counted; an event outside the list is refused.
var dispatcherEvents = map[string]map[string]dispatcherField{
	"dispatcher_assignment_failed": {"error_code": fieldCode, "kind": fieldWord, "terminal": fieldBool, "attempt": fieldCount, "provider_status": fieldStatus, "provider_reason": fieldWord, "reason": fieldPhrase},
	"provider_schema_invalid":      {"field_path": fieldPath, "expected_type": fieldPhrase, "actual_type": fieldPhrase, "response_size_bytes": fieldCount, "provider_request_id": fieldID},
	"provider_script_unconverted":  {"tokens": fieldCount, "unconverted": fieldCount, "reason": fieldWord},
	"finalize_failed":              {"error_code": fieldCode, "terminal": fieldBool, "attempt": fieldCount},
}

type dispatcherEventBody struct {
	Event  string                     `json:"event"`
	JobID  string                     `json:"job_id"`
	Fields map[string]json.RawMessage `json:"fields"`
}

func dispatcherFieldValue(kind dispatcherField, raw json.RawMessage) (any, bool) {
	switch kind {
	case fieldBool:
		var value bool
		if json.Unmarshal(raw, &value) != nil {
			return nil, false
		}
		return value, true
	case fieldCount, fieldStatus:
		var value int64
		if json.Unmarshal(raw, &value) != nil || value < 0 || value > 1<<40 || kind == fieldStatus && (value < 100 || value > 599) {
			return nil, false
		}
		return value, true
	}
	var value string
	if json.Unmarshal(raw, &value) != nil {
		return nil, false
	}
	pattern := map[dispatcherField]*regexp.Regexp{fieldCode: dispatcherCode, fieldWord: dispatcherWord, fieldPhrase: dispatcherPhrase, fieldPath: dispatcherPath, fieldID: dispatcherID}[kind]
	return value, pattern.MatchString(value)
}

// dispatcherEventHandler logs an allowlisted dispatcher event as transcription.<event>. It changes no state, so
// the dispatcher calls it best effort and an API without the route answers 404.
func dispatcherEventHandler(auth WorkloadAuthorizer) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := auth.AuthorizeWorkload(r.Context(), r, transcriptionWorkloadRole); err != nil {
			writeWorkloadUnauthorized(w, r, err)
			return
		}
		var body dispatcherEventBody
		if err := decodeJSON(r, &body); err != nil {
			writeError(w, http.StatusBadRequest, "request.invalid", "Invalid dispatcher event")
			return
		}
		fields, known := dispatcherEvents[body.Event]
		jobID, err := utilities.ParseID(body.JobID)
		if !known || err != nil || len(body.Fields) > 16 {
			writeError(w, http.StatusBadRequest, "request.invalid", "Invalid dispatcher event")
			return
		}
		attrs := []any{"event", "transcription." + body.Event, "job_id", jobID.String()}
		names := make([]string, 0, len(body.Fields))
		for name := range body.Fields {
			names = append(names, name)
		}
		slices.Sort(names)
		dropped := 0
		for _, name := range names {
			kind, allowed := fields[name]
			value, valid := dispatcherFieldValue(kind, body.Fields[name])
			if !allowed || !valid {
				dropped++
				continue
			}
			attrs = append(attrs, name, value)
		}
		if dropped > 0 {
			attrs = append(attrs, "dropped_fields", dropped)
		}
		level := slog.LevelWarn
		if body.Event == "provider_script_unconverted" {
			level = slog.LevelInfo
		}
		observability.RequestLogger(r.Context()).Log(r.Context(), level, "transcription dispatcher event", attrs...)
		w.WriteHeader(http.StatusNoContent)
	}
}
