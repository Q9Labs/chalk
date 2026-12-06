package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/transcripts"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type allowedWorkload struct{}

func (allowedWorkload) AuthorizeWorkload(context.Context, *http.Request, string) error { return nil }

type retryingWorkerService struct {
	TranscriptWorkerService
	job transcripts.Job
}

func (s retryingWorkerService) Retry(context.Context, transcripts.RetryInput) (transcripts.Job, error) {
	return s.job, nil
}

func newTestID(t *testing.T) utilities.ID {
	t.Helper()
	id, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// A failed Transcript had no reason in the log store: the dispatcher logs to CloudWatch only. The API now logs
// each failure the dispatcher reports, once it is committed, with the ids an operator searches by.
func TestARetryReportLogsWhyTheTranscriptionJobFailed(t *testing.T) {
	job := transcripts.Job{ID: newTestID(t), TenantID: newTestID(t), RecordingID: newTestID(t), EpisodeID: newTestID(t), TranscriptID: newTestID(t), State: transcripts.JobStateDeadLetter, ErrorCode: "provider_schema_invalid", Attempt: 2, AttemptLimit: 4}
	for _, tc := range []struct {
		name string
		job  func(transcripts.Job) transcripts.Job
		want []string
	}{
		{"terminal", func(j transcripts.Job) transcripts.Job { return j }, []string{`"event":"transcription.job_failed"`, `"stage":"chunk"`, `"error_code":"provider_schema_invalid"`, `"terminal":true`, `"attempt":2`, `"episode_id":"` + job.EpisodeID.String() + `"`, `"transcript_id":"` + job.TranscriptID.String() + `"`}},
		{"retried", func(j transcripts.Job) transcripts.Job { j.State = transcripts.JobStateRetryable; return j }, []string{`"terminal":false`}},
		{"handed back on its last attempt", func(j transcripts.Job) transcripts.Job { j.ErrorCode = "timeout_reserve"; return j }, []string{`"error_code":"timeout_reserve"`, `"terminal":true`}},
		{"handed back before the deadline", func(j transcripts.Job) transcripts.Job {
			j.ErrorCode, j.State = "timeout_reserve", transcripts.JobStateRetryable
			return j
		}, nil},
		{"a code outside the shape", func(j transcripts.Job) transcripts.Job { j.ErrorCode = "Failed: https://example.test/a?b"; return j }, []string{`"error_code":"invalid_code"`}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			logs := captureLogs(t)
			body := `{"job_id":"` + job.ID.String() + `","attempt":2,"lease_token":"synthetic-lease","error_code":"x","terminal":true}`
			recorder := httptest.NewRecorder()
			workerRetryHandler(retryingWorkerService{job: tc.job(job)}, allowedWorkload{})(recorder, httptest.NewRequest(http.MethodPost, "/internal/v1/transcription/jobs/retry", strings.NewReader(body)))
			if recorder.Code != http.StatusOK {
				t.Fatalf("status = %d", recorder.Code)
			}
			if tc.want == nil {
				if strings.Contains(logs.String(), "transcription.job_failed") {
					t.Fatalf("a hand-back before the deadline logged a failure: %s", logs)
				}
				return
			}
			for _, want := range tc.want {
				if !strings.Contains(logs.String(), want) {
					t.Errorf("log lacks %s: %s", want, logs)
				}
			}
			if strings.Contains(logs.String(), "synthetic-lease") || strings.Contains(logs.String(), "example.test") {
				t.Errorf("log carries the lease or the raw code: %s", logs)
			}
		})
	}
}

func postDispatcherEvent(t *testing.T, body string) (*httptest.ResponseRecorder, string) {
	t.Helper()
	logs := captureLogs(t)
	recorder := httptest.NewRecorder()
	dispatcherEventHandler(allowedWorkload{})(recorder, httptest.NewRequest(http.MethodPost, "/internal/v1/transcription/jobs/events", strings.NewReader(body)))
	return recorder, logs.String()
}

// The dispatcher's own failure events reach the store through the API, field by field through an allowlist.
func TestDispatcherEventsReachTheLogThroughAnAllowlist(t *testing.T) {
	jobID := newTestID(t).String()
	recorder, logs := postDispatcherEvent(t, `{"event":"dispatcher_assignment_failed","job_id":"`+jobID+`","fields":{
		"error_code":"provider_rejected","kind":"nonretryable","terminal":true,"attempt":1,"provider_status":422,
		"provider_reason":"3007","reason":"audio duration bound exceeded",
		"url":"https://storage.example.test/chunk?X-Amz-Signature=synthetic","provider_message":"Bearer synthetic-token"}}`)
	if recorder.Code != http.StatusNoContent {
		t.Fatalf("status = %d", recorder.Code)
	}
	for _, want := range []string{`"level":"WARN"`, `"event":"transcription.dispatcher_assignment_failed"`, `"job_id":"` + jobID + `"`, `"error_code":"provider_rejected"`, `"kind":"nonretryable"`, `"provider_status":422`, `"provider_reason":"3007"`, `"reason":"audio duration bound exceeded"`, `"terminal":true`, `"dropped_fields":2`} {
		if !strings.Contains(logs, want) {
			t.Errorf("log lacks %s: %s", want, logs)
		}
	}
	if strings.Contains(logs, "synthetic") || strings.Contains(logs, "example.test") {
		t.Errorf("a field outside the allowlist reached the log: %s", logs)
	}

	_, logs = postDispatcherEvent(t, `{"event":"provider_schema_invalid","job_id":"`+jobID+`","fields":{"field_path":"$.segments[3].start","expected_type":"number","actual_type":"string","response_size_bytes":812,"provider_request_id":"req_123"}}`)
	for _, want := range []string{`"event":"transcription.provider_schema_invalid"`, `"field_path":"$.segments[3].start"`, `"provider_request_id":"req_123"`} {
		if !strings.Contains(logs, want) {
			t.Errorf("log lacks %s: %s", want, logs)
		}
	}

	_, logs = postDispatcherEvent(t, `{"event":"provider_script_unconverted","job_id":"`+jobID+`","fields":{"tokens":12,"unconverted":3,"reason":"no_mapping"}}`)
	if !strings.Contains(logs, `"level":"INFO"`) || !strings.Contains(logs, `"unconverted":3`) {
		t.Errorf("log = %s", logs)
	}

	_, logs = postDispatcherEvent(t, `{"event":"finalize_failed","job_id":"`+jobID+`","fields":{"error_code":"network_failure","attempt":3,"terminal":false,"reason":"spoken text"}}`)
	if !strings.Contains(logs, `"event":"transcription.finalize_failed"`) || !strings.Contains(logs, `"dropped_fields":1`) || strings.Contains(logs, "spoken text") {
		t.Errorf("log = %s", logs)
	}
}

func TestADispatcherEventOutsideTheListIsRefused(t *testing.T) {
	jobID := newTestID(t).String()
	for name, body := range map[string]string{
		"unknown event": `{"event":"transcript_text","job_id":"` + jobID + `","fields":{}}`,
		"bad job id":    `{"event":"finalize_failed","job_id":"job-1","fields":{}}`,
		"unknown key":   `{"event":"finalize_failed","job_id":"` + jobID + `","fields":{},"text":"hello"}`,
	} {
		recorder, logs := postDispatcherEvent(t, body)
		if recorder.Code != http.StatusBadRequest || strings.Contains(logs, "transcription dispatcher event") {
			t.Errorf("%s: status %d, log %s", name, recorder.Code, logs)
		}
	}
}
