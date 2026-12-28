package httpapi

import (
	"errors"
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func recorderWorkerClaimHandler(service RecorderWorkerService) http.HandlerFunc {
	return func(w http.ResponseWriter, request *http.Request) {
		identity, ok := recorderWorkerRequestIdentity(w, request)
		if !ok {
			return
		}
		body, ok := decodeRecorderWorkerBody[recorderprotocol.ClaimRequest](w, request)
		if !ok {
			return
		}
		leaseFor, valid := recorderWorkerLeaseDuration(body.LeaseForSeconds)
		if !valid {
			writeError(w, http.StatusBadRequest, "request.invalid", "Invalid lease duration")
			return
		}
		claimRequestID, err := utilities.ParseID(body.ClaimRequestID)
		if err != nil {
			writeError(w, http.StatusBadRequest, "request.invalid", "Invalid claim request id")
			return
		}
		leaseToken, err := utilities.NewID()
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, "service.unavailable", "Recorder worker service is unavailable")
			return
		}
		job, err := service.Claim(request.Context(), recordingpipeline.ClaimInput{
			ManagedWorker:          true,
			ClaimRequestID:         claimRequestID,
			Kind:                   recorderWorkerJobKind(identity.Role),
			SupportsCompletionOnly: body.SupportsCompletionOnly, SupportsAudioLevels: body.SupportsAudioLevels,
			Owner:      recorderWorkerLeaseOwner(identity),
			ProcessID:  identity.ProcessID,
			LeaseToken: leaseToken.String(),
			LeaseFor:   leaseFor,
		})
		if err != nil {
			if errors.Is(err, recordingpipeline.ErrJobNotFound) {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			// A worker that drains hangs up on the claim it is waiting on.
			if request.Context().Err() != nil {
				return
			}
			writeRecorderWorkerError(w, err)
			return
		}
		if job.Authority == nil {
			writeError(w, http.StatusInternalServerError, "internal.error", "Recorder claim authority is unavailable")
			return
		}
		response := recorderprotocol.ClaimResponse{
			ClaimRequestID: claimRequestID.String(), Envelope: job.Authority.Envelope,
			EnvelopeDigest: recordingpipeline.EnvelopeDigestHex(job.Authority.EnvelopeDigest),
			LeaseToken:     job.Authority.LeaseToken, LeaseOwner: job.Authority.LeaseOwner,
			LeaseExpiresAt: utilities.FormatTimestamp(job.Authority.LeaseExpiresAt),
		}
		if body.SupportsClaimCorrelation {
			response.JourneyID, response.TraceID = job.Authority.JourneyID.String(), job.Authority.TraceID
		}
		writeJSON(w, http.StatusOK, response)
	}
}
