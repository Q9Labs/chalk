package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/q9labs/chalk/apps/api/internal/obs"
	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// init gives kernel records a valid envelope in test binaries, which never run
// the API's obs.Configure; the API replaces it with the real environment at
// startup.
func init() {
	obs.Configure(obs.Config{Mode: obs.ModeAuto, Module: "api", Env: "test"})
}

func mountTranscriptWorkerRoutes(r chi.Router, service TranscriptWorkerService, authorizer WorkloadAuthorizer, manifests ManifestAuthority, chunks ChunkAuthority, results ResultAuthority) {
	if service == nil || authorizer == nil || manifests == nil || chunks == nil || results == nil {
		return
	}
	r.Route("/internal/v1/transcription/jobs", func(r chi.Router) {
		r.Post("/claim", workerClaimHandler(service, authorizer, chunks, manifests, results))
		r.Post("/heartbeat", workerHeartbeatHandler(service, authorizer))
		r.Post("/retry", workerRetryHandler(service, authorizer))
		r.Post("/complete", workerCompleteHandler(service, authorizer, results))
		r.Post("/cancel", workerCancelHandler(service, authorizer))
		r.Post("/events", dispatcherEventHandler(authorizer))
	})
}

type workerLeaseBody struct {
	JobID      string `json:"job_id"`
	Attempt    int    `json:"attempt"`
	LeaseToken string `json:"lease_token"`
}

func decodeWorkerLease(r *http.Request) (utilities.ID, workerLeaseBody, error) {
	var body workerLeaseBody
	if err := decodeJSON(r, &body); err != nil {
		return utilities.ID{}, workerLeaseBody{}, err
	}
	id, err := utilities.ParseID(body.JobID)
	if err != nil {
		return utilities.ID{}, workerLeaseBody{}, errors.New("invalid job id")
	}
	return id, body, nil
}
func workerHeartbeatHandler(service TranscriptWorkerService, auth WorkloadAuthorizer) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := auth.AuthorizeWorkload(r.Context(), r, transcriptionWorkloadRole); err != nil {
			writeWorkloadUnauthorized(w, r, err)
			return
		}
		jobID, body, err := decodeWorkerLease(r)
		if err != nil {
			writeError(w, http.StatusBadRequest, "request.invalid", "Invalid request body")
			return
		}
		job, err := service.Heartbeat(r.Context(), transcripts.LeaseInput{JobID: jobID, Attempt: body.Attempt, LeaseOwner: transcriptionWorkloadRole, LeaseToken: body.LeaseToken, Now: time.Now()}, time.Now().Add(transcriptionWorkLeaseDuration))
		if err != nil {
			writeWorkerError(w, r, err)
			return
		}
		writeJSON(w, http.StatusOK, workerJobResponse(job))
	}
}

type workerRetryBody struct {
	workerLeaseBody
	RetryAt   string `json:"retry_at"`
	Terminal  *bool  `json:"terminal"`
	ErrorCode string `json:"error_code"`
}

func workerRetryHandler(service TranscriptWorkerService, auth WorkloadAuthorizer) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := auth.AuthorizeWorkload(r.Context(), r, transcriptionWorkloadRole); err != nil {
			writeWorkloadUnauthorized(w, r, err)
			return
		}
		id, body, err := workerRetryInput(r)
		if err != nil {
			writeError(w, http.StatusBadRequest, "request.invalid", "Invalid retry request")
			return
		}
		available := time.Now()
		if body.RetryAt != "" {
			available, err = time.Parse(time.RFC3339Nano, body.RetryAt)
			if err != nil {
				writeError(w, http.StatusBadRequest, "request.invalid", "Invalid retry time")
				return
			}
		}
		terminal := body.Terminal != nil && *body.Terminal
		job, err := service.Retry(r.Context(), transcripts.RetryInput{LeaseInput: transcripts.LeaseInput{JobID: id, Attempt: body.Attempt, LeaseOwner: transcriptionWorkloadRole, LeaseToken: body.LeaseToken, Now: time.Now()}, AvailableAt: available, ErrorCode: body.ErrorCode, ErrorDetail: "dispatcher retry", Terminal: terminal})
		if err != nil {
			writeWorkerError(w, r, err)
			return
		}
		logTranscriptJobFailure(r.Context(), "chunk", job)
		obs.Decision(r.Context(), obs.EventTranscriptJobRetry, job.State, "",
			obs.F(obs.FieldJobID, id.String()), obs.F(obs.FieldAttempt, body.Attempt), obs.F(obs.FieldTranscriptErrorCode, body.ErrorCode))
		writeJSON(w, http.StatusOK, workerJobResponse(job))
	}
}
func workerRetryInput(r *http.Request) (utilities.ID, workerRetryBody, error) {
	var body workerRetryBody
	if err := decodeJSON(r, &body); err != nil {
		return utilities.ID{}, body, err
	}
	id, err := utilities.ParseID(body.JobID)
	if err != nil {
		return utilities.ID{}, body, err
	}
	return id, body, nil
}

type workerCompleteBody struct {
	workerLeaseBody
	ResultSHA256                    string          `json:"result_sha256"`
	ResultSizeBytes                 int64           `json:"result_size_bytes"`
	ContentType                     string          `json:"content_type"`
	Provider                        string          `json:"provider"`
	Model                           string          `json:"model"`
	VersionContract                 string          `json:"version_contract"`
	ExecutionIdentity               string          `json:"execution_identity"`
	ProviderRequestID               string          `json:"provider_request_id"`
	Language                        string          `json:"language"`
	BilledAudioSeconds              *float64        `json:"billed_audio_seconds"`
	MeasuredAudioMS                 int64           `json:"measured_audio_ms"`
	ProviderObservedDurationSeconds *float64        `json:"provider_observed_duration_seconds"`
	ProviderObservedDurationMS      *int64          `json:"provider_observed_duration_ms"`
	Quality                         json.RawMessage `json:"quality"`
}

func workerCompleteHandler(service TranscriptWorkerService, auth WorkloadAuthorizer, results ResultAuthority) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := auth.AuthorizeWorkload(r.Context(), r, transcriptionWorkloadRole); err != nil {
			writeWorkloadUnauthorized(w, r, err)
			return
		}
		var body workerCompleteBody
		if err := decodeJSON(r, &body); err != nil {
			writeError(w, http.StatusBadRequest, "request.invalid", "Invalid completion request")
			return
		}
		jobID, err := utilities.ParseID(body.JobID)
		if err != nil {
			writeError(w, http.StatusBadRequest, "request.invalid", "Invalid job id")
			return
		}
		checksum, err := decodeChecksum(body.ResultSHA256)
		if err != nil {
			writeError(w, http.StatusBadRequest, "request.invalid", "Invalid checksum")
			return
		}
		resolver, ok := service.(interface {
			ResultKey(context.Context, transcripts.LeaseInput) (string, error)
		})
		if !ok {
			writeError(w, http.StatusServiceUnavailable, "workload.unavailable", "Result key authority unavailable")
			return
		}
		lease := transcripts.LeaseInput{JobID: jobID, Attempt: body.Attempt, LeaseOwner: transcriptionWorkloadRole, LeaseToken: body.LeaseToken, Now: time.Now()}
		resultKey, err := resolver.ResultKey(r.Context(), lease)
		if err != nil {
			writeWorkerError(w, r, err)
			return
		}
		if err := results.VerifyResult(r.Context(), ResultVerification{JobID: jobID, Attempt: body.Attempt, Key: resultKey, ContentType: body.ContentType, Size: body.ResultSizeBytes, SHA256: checksum}); err != nil {
			obs.Decision(r.Context(), obs.EventTranscriptJobComplete, "rejected", obs.ReasonTranscriptResultVerificationFailed,
				obs.F(obs.FieldJobID, jobID.String()), obs.F(obs.FieldAttempt, body.Attempt))
			writeError(w, http.StatusBadGateway, "result.verification_failed", "Result object verification failed")
			return
		}
		observedDurationMS := body.ProviderObservedDurationMS
		if observedDurationMS == nil && body.ProviderObservedDurationSeconds != nil {
			value := int64(math.Round(*body.ProviderObservedDurationSeconds * 1000))
			observedDurationMS = &value
		}
		result, err := service.AcceptResult(r.Context(), transcripts.ResultInput{JobID: jobID, Attempt: body.Attempt, LeaseOwner: transcriptionWorkloadRole, LeaseToken: body.LeaseToken, Provider: body.Provider, Model: body.Model, ProviderVersion: body.VersionContract, ProviderRequestID: body.ProviderRequestID, ExecutionIdentity: body.ExecutionIdentity, MeasuredAudioMS: body.MeasuredAudioMS, ProviderObservedDurationMS: observedDurationMS, ResultSHA256: checksum, ResultSize: body.ResultSizeBytes, ResultContentType: body.ContentType, Language: body.Language, Quality: body.Quality, Now: time.Now()})
		if err != nil {
			obs.Decision(r.Context(), obs.EventTranscriptJobComplete, "error", obs.ReasonTranscriptAcceptFailed,
				obs.F(obs.FieldJobID, jobID.String()), obs.F(obs.FieldAttempt, body.Attempt))
			writeWorkerError(w, r, err)
			return
		}
		obs.Decision(r.Context(), obs.EventTranscriptJobComplete, "accepted", "",
			obs.F(obs.FieldJobID, jobID.String()), obs.F(obs.FieldAttempt, body.Attempt))
		writeJSON(w, http.StatusOK, result)
	}
}

func workerCancelHandler(service TranscriptWorkerService, auth WorkloadAuthorizer) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := auth.AuthorizeWorkload(r.Context(), r, transcriptionWorkloadRole); err != nil {
			writeWorkloadUnauthorized(w, r, err)
			return
		}
		jobID, body, err := decodeWorkerLease(r)
		if err != nil {
			writeError(w, http.StatusBadRequest, "request.invalid", "Invalid cancellation request")
			return
		}
		job, err := service.Cancel(r.Context(), transcripts.CancelInput{LeaseInput: transcripts.LeaseInput{JobID: jobID, Attempt: body.Attempt, LeaseOwner: transcriptionWorkloadRole, LeaseToken: body.LeaseToken, Now: time.Now()}, ErrorCode: "worker.cancelled", ErrorDetail: "worker cancelled"})
		if err != nil {
			writeWorkerError(w, r, err)
			return
		}
		writeJSON(w, http.StatusOK, workerJobResponse(job))
	}
}

type workerJobResponseBody struct {
	JobID        string `json:"job_id"`
	State        string `json:"state"`
	Attempt      int    `json:"attempt"`
	AttemptLimit int    `json:"attempt_limit"`
}

func workerJobResponse(job transcripts.Job) workerJobResponseBody {
	return workerJobResponseBody{JobID: job.ID.String(), State: job.State, Attempt: job.Attempt, AttemptLimit: job.AttemptLimit}
}

// writeWorkloadUnauthorized answers 401 and logs why the workload was refused.
// The log names one reason from the fixed list the authorizer returns, never
// the error text or any request header. A validly signed request from an older
// release is not a fault: a deploy replaced it, so it gets a distinct 409 and
// an Info line, and the worker stops on its own.
func writeWorkloadUnauthorized(w http.ResponseWriter, r *http.Request, rejection error) {
	if errors.Is(rejection, errWorkloadSuperseded) {
		observability.RequestLogger(r.Context()).InfoContext(r.Context(), "workload release superseded", "event", "workload.release_superseded",
			"method", r.Method, "route", r.URL.Path)
		writeError(w, http.StatusConflict, "workload.release_superseded", "Workload release was superseded")
		return
	}
	reason := "unrecognized"
	for _, known := range workloadRejectionReasons {
		if errors.Is(rejection, known) {
			reason = known.Error()
			break
		}
	}
	observability.RequestLogger(r.Context()).WarnContext(r.Context(), "workload authorization rejected", "event", "workload.unauthorized",
		"method", r.Method, "route", r.URL.Path, "reason", reason)
	writeError(w, http.StatusUnauthorized, "workload.unauthorized", "Workload authorization failed")
}

func writeWorkerError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, transcripts.ErrInvalidLease), errors.Is(err, transcripts.ErrInvalidArtifact):
		writeError(w, http.StatusBadRequest, "request.invalid", "Invalid artifact worker request")
	case errors.Is(err, transcripts.ErrJobNotFound):
		writeError(w, http.StatusNotFound, "job.not_found", "Artifact job was not found")
	case errors.Is(err, transcripts.ErrArtifactRepository):
		observability.LogHTTPError(r.Context(), r.Method, r.URL.Path, "service.unavailable", err)
		writeError(w, http.StatusServiceUnavailable, "service.unavailable", "Artifact worker is unavailable")
	case errors.Is(err, transcripts.ErrStaleLease):
		writeError(w, http.StatusConflict, "lease.stale", "Lease is stale or expired")
	case errors.Is(err, transcripts.ErrNoClaimableJob):
		writeError(w, http.StatusNoContent, "work.none_available", "No work is currently available")
	case errors.Is(err, transcripts.ErrDuplicateResult):
		writeError(w, http.StatusConflict, "result.duplicate", "A result was already accepted")
	default:
		observability.LogHTTPError(r.Context(), r.Method, r.URL.Path, "internal.error", err)
		writeError(w, http.StatusInternalServerError, "internal.error", "Artifact worker operation failed")
	}
}

func decodeJSON(r *http.Request, target any) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return err
	}
	if len(bytes.TrimSpace(body)) == 0 {
		return errors.New("empty body")
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return errors.New("multiple JSON values")
	}
	return nil
}
