package httpapi

import (
	"net/http"
	"strconv"
)

type APIError struct {
	Status     int
	Code       string
	Message    string
	RetryAfter int
}

func (err APIError) Error() string {
	return err.Code
}

var (
	apiErrorUnauthenticated    = APIError{Status: http.StatusUnauthorized, Code: "access.unauthenticated", Message: "Authentication required"}
	apiErrorForbidden          = APIError{Status: http.StatusForbidden, Code: "access.forbidden", Message: "Access denied"}
	apiErrorServiceUnavailable = APIError{Status: http.StatusServiceUnavailable, Code: "service.unavailable", Message: "Service is not ready"}
	apiErrorInvalidRequest     = APIError{Status: http.StatusBadRequest, Code: "request.invalid", Message: "Invalid request body"}
	apiErrorTelemetryRefused   = APIError{Status: http.StatusBadRequest, Code: "telemetry.refused", Message: "Telemetry batch refused"}
	apiErrorInvalidPageSize    = APIError{Status: http.StatusBadRequest, Code: "pagination.invalid_page_size", Message: "Invalid page size"}
	apiErrorInvalidCursor      = APIError{Status: http.StatusBadRequest, Code: "pagination.invalid_cursor", Message: "Invalid cursor"}
	apiErrorInvalidTenantID    = APIError{Status: http.StatusBadRequest, Code: "tenant.invalid_id", Message: "Invalid tenant id"}
	apiErrorInvalidTenantName  = APIError{Status: http.StatusBadRequest, Code: "tenant.invalid_name", Message: "Invalid tenant name"}

	apiErrorInvalidTenantField      = APIError{Status: http.StatusBadRequest, Code: "tenant.invalid_field", Message: "Invalid tenant field"}
	apiErrorInvalidTenantCORSOrigin = APIError{Status: http.StatusBadRequest, Code: "tenant.invalid_cors_origin", Message: "Use up to 32 exact HTTPS origins; HTTP is allowed only for localhost or loopback addresses"}
	apiErrorTenantNotFound          = APIError{Status: http.StatusNotFound, Code: "tenant.not_found", Message: "Tenant not found"}
	apiErrorRateLimited             = APIError{Status: http.StatusTooManyRequests, Code: "request.rate_limited", Message: "Too many requests"}
	apiErrorPayloadTooLarge         = APIError{Status: http.StatusRequestEntityTooLarge, Code: "request.payload_too_large", Message: "Request body is too large"}
	apiErrorInternal                = APIError{Status: http.StatusInternalServerError, Code: "service.internal_error", Message: "Internal server error"}
	apiErrorInvalidUserID           = APIError{Status: http.StatusBadRequest, Code: "user.invalid_id", Message: "Invalid user id"}

	apiErrorInvalidMembershipID   = APIError{Status: http.StatusBadRequest, Code: "membership.invalid_id", Message: "Invalid membership id"}
	apiErrorInvalidMembershipRole = APIError{Status: http.StatusBadRequest, Code: "membership.invalid_role", Message: "Invalid membership role"}
	apiErrorMembershipNotFound    = APIError{Status: http.StatusNotFound, Code: "membership.not_found", Message: "Membership not found"}

	apiErrorInvalidSpaceID                  = APIError{Status: http.StatusBadRequest, Code: "space.invalid_id", Message: "Invalid Space id"}
	apiErrorInvalidEpisodeID                = APIError{Status: http.StatusBadRequest, Code: "episode.invalid_id", Message: "Invalid Episode id"}
	apiErrorInvalidSpaceName                = APIError{Status: http.StatusBadRequest, Code: "space.invalid_name", Message: "Invalid Space name"}
	apiErrorInvalidSpaceSlug                = APIError{Status: http.StatusBadRequest, Code: "space.invalid_slug", Message: "Invalid Space slug"}
	apiErrorInvalidMediaPlane               = APIError{Status: http.StatusBadRequest, Code: "space.invalid_media_plane", Message: "Invalid media plane: use chalk_sfu"}
	apiErrorInvalidSpaceField               = APIError{Status: http.StatusBadRequest, Code: "space.invalid_field", Message: "Invalid Space field"}
	apiErrorSpaceSlugAlreadyUsed            = APIError{Status: http.StatusConflict, Code: "space.slug_conflict", Message: "Space slug already used"}
	apiErrorSpaceNotFound                   = APIError{Status: http.StatusNotFound, Code: "space.not_found", Message: "Space not found"}
	apiErrorInvalidSpaceArchiveFilter       = APIError{Status: http.StatusBadRequest, Code: "space.invalid_archive_filter", Message: "Invalid archived filter"}
	apiErrorInvalidSpaceOrder               = APIError{Status: http.StatusBadRequest, Code: "space.invalid_order", Message: "order must be created or active"}
	apiErrorEpisodeNotFound                 = APIError{Status: http.StatusNotFound, Code: "episode.not_found", Message: "Episode not found"}
	apiErrorInvalidParticipantID            = APIError{Status: http.StatusBadRequest, Code: "participant.invalid_id", Message: "Invalid Participant id"}
	apiErrorInvalidRequestKey               = APIError{Status: http.StatusBadRequest, Code: "request.invalid_idempotency_key", Message: "Idempotency-Key must contain 16 to 128 ASCII letters, digits, underscores, or hyphens"}
	apiErrorEpisodeNotActive                = APIError{Status: http.StatusConflict, Code: "episode.not_active", Message: "Episode is not active"}
	apiErrorEpisodeControlBusy              = APIError{Status: http.StatusConflict, Code: "episode.control_busy", Message: "Another Episode control operation is still being applied"}
	apiErrorParticipantNotFound             = APIError{Status: http.StatusNotFound, Code: "participant.not_found", Message: "Participant not found"}
	apiErrorParticipantNotActive            = APIError{Status: http.StatusConflict, Code: "participant.not_active", Message: "Participant is not active"}
	apiErrorParticipantGenerationMismatch   = APIError{Status: http.StatusConflict, Code: "participant.generation_mismatch", Message: "Participant generation does not match"}
	apiErrorIdempotencyConflict             = APIError{Status: http.StatusConflict, Code: "request.idempotency_conflict", Message: "Idempotency key was already used for another request"}
	apiErrorIdentityKindConflict            = APIError{Status: http.StatusConflict, Code: "identity.kind_conflict", Message: "Identity kind conflicts with the registered identity"}
	apiErrorIdentityKindForbidden           = APIError{Status: http.StatusForbidden, Code: "identity.kind_forbidden", Message: "Only a Tenant API key or service may hold an agent participant's seat"}
	apiErrorParticipantCapabilityDenied     = APIError{Status: http.StatusForbidden, Code: "participant.capability_denied", Message: "The Participant's role does not allow this"}
	apiErrorParticipantDescriptionForbidden = APIError{Status: http.StatusForbidden, Code: "participant.description_forbidden", Message: "Only a backend credential may set a participant description"}
	apiErrorEpisodeCapacityExceeded         = APIError{Status: http.StatusConflict, Code: "episode.capacity_exceeded", Message: "Episode capacity is exhausted"}
	apiErrorMediaPlaneUnavailable           = APIError{Status: http.StatusServiceUnavailable, Code: "media.unavailable", Message: "Media plane is unavailable"}
	// apiErrorEpisodeParticipantLimitReached tells a person the call is full, so a client shows that and does not retry. It
	// is not episode.capacity_exceeded, which also answers an Episode that already exists.
	apiErrorEpisodeParticipantLimitReached = APIError{Status: http.StatusConflict, Code: "episode.participant_limit_reached", Message: "This call is full"}
	// apiErrorMediaCapacityWait asks a call to wait while room for it starts; its Retry-After is the wait.
	apiErrorMediaCapacityWait       = APIError{Status: http.StatusServiceUnavailable, Code: "media.capacity_wait", Message: "Room for this call is starting; retry after the Retry-After delay"}
	apiErrorMediaClientUnsupported  = APIError{Status: http.StatusConflict, Code: "media.client_unsupported", Message: "This call needs a newer version of Chalk. Update the app and try again."}
	apiErrorMediaConnectionNotFound = APIError{Status: http.StatusNotFound, Code: "media.connection_not_found", Message: "Media connection not found"}

	apiErrorInvalidRecordingID        = APIError{Status: http.StatusBadRequest, Code: "recording.invalid_id", Message: "Invalid recording id"}
	apiErrorInvalidStorageProvider    = APIError{Status: http.StatusBadRequest, Code: "storage.invalid_provider", Message: "Invalid storage provider"}
	apiErrorInvalidStorageKey         = APIError{Status: http.StatusBadRequest, Code: "storage.invalid_key", Message: "Invalid storage key"}
	apiErrorInvalidURLExpiration      = APIError{Status: http.StatusBadRequest, Code: "url.invalid_expiration", Message: "Invalid url expiration"}
	apiErrorRecordingNotReady         = APIError{Status: http.StatusBadRequest, Code: "recording.not_ready", Message: "Recording is not ready"}
	apiErrorRecordingNotFound         = APIError{Status: http.StatusNotFound, Code: "recording.not_found", Message: "Recording not found"}
	apiErrorRecordingDeleteConflict   = APIError{Status: http.StatusConflict, Code: "recording.delete_conflict", Message: "Recording still has active capture, export, or transcription work"}
	apiErrorRecordingExportRetryLimit = APIError{Status: http.StatusConflict, Code: "recording.export_retry_limit_reached", Message: "Recording Export retry limit reached"}
	apiErrorRecordingArtifactNotFound = APIError{Status: http.StatusNotFound, Code: "recording_artifact.not_found", Message: "Recording artifact not found"}

	apiErrorInvalidTranscriptID     = APIError{Status: http.StatusBadRequest, Code: "transcript.invalid_id", Message: "Invalid transcript id"}
	apiErrorTranscriptionDisabled   = APIError{Status: http.StatusConflict, Code: "transcript.disabled", Message: "Transcription is disabled for this Episode"}
	apiErrorTranscriptSourceExpired = APIError{Status: http.StatusConflict, Code: "transcript.source_expired", Message: "The temporary transcription source has expired"}
	apiErrorTranscriptAlreadyExists = APIError{Status: http.StatusConflict, Code: "transcript.already_exists", Message: "A Transcript already exists for this Recording"}
	apiErrorTranscriptNotFound      = APIError{Status: http.StatusNotFound, Code: "transcript.not_found", Message: "Transcript not found"}
	apiErrorTranscriptNotReady      = APIError{Status: http.StatusConflict, Code: "transcript.not_ready", Message: "Transcript artifact is not ready"}

	apiErrorInvalidWebhookEndpointID        = APIError{Status: http.StatusBadRequest, Code: "webhook.invalid_endpoint_id", Message: "Invalid webhook endpoint id"}
	apiErrorInvalidWebhookDeliveryID        = APIError{Status: http.StatusBadRequest, Code: "webhook.invalid_delivery_id", Message: "Invalid webhook delivery id"}
	apiErrorInvalidWebhookURL               = APIError{Status: http.StatusBadRequest, Code: "webhook.invalid_url", Message: "Invalid webhook URL"}
	apiErrorUnsafeWebhookURL                = APIError{Status: http.StatusBadRequest, Code: "webhook.unsafe_url", Message: "Webhook URL is not a safe public HTTPS destination"}
	apiErrorInvalidWebhookEventType         = APIError{Status: http.StatusBadRequest, Code: "webhook.invalid_event_type", Message: "Invalid webhook event type"}
	apiErrorWebhookEventTypeUnavailable     = APIError{Status: http.StatusConflict, Code: "webhook.event_type_unavailable", Message: "Webhook event type is not available"}
	apiErrorInvalidWebhookAPIVersion        = APIError{Status: http.StatusBadRequest, Code: "webhook.invalid_api_version", Message: "Invalid webhook API version"}
	apiErrorWebhookEndpointLimit            = APIError{Status: http.StatusConflict, Code: "webhook.endpoint_limit_reached", Message: "Webhook endpoint limit reached"}
	apiErrorWebhookEndpointNotFound         = APIError{Status: http.StatusNotFound, Code: "webhook.endpoint_not_found", Message: "Webhook endpoint not found"}
	apiErrorWebhookDeliveryNotFound         = APIError{Status: http.StatusNotFound, Code: "webhook.delivery_not_found", Message: "Webhook delivery not found"}
	apiErrorWebhookDeliveryNotRedeliverable = APIError{Status: http.StatusConflict, Code: "webhook.delivery_not_redeliverable", Message: "Webhook delivery cannot be redelivered"}
	apiErrorWebhookEventErased              = APIError{Status: http.StatusGone, Code: "webhook.event_erased", Message: "Webhook event body was erased"}
	apiErrorWebhookRevisionConflict         = APIError{Status: http.StatusPreconditionFailed, Code: "webhook.endpoint_revision_conflict", Message: "Webhook endpoint revision does not match"}
	apiErrorWebhookIdempotencyRequired      = APIError{Status: http.StatusBadRequest, Code: "webhook.idempotency_key_required", Message: "Idempotency-Key is required"}
	apiErrorWebhookIdempotencyConflict      = APIError{Status: http.StatusConflict, Code: "webhook.idempotency_conflict", Message: "Idempotency key was used for another request"}
	apiErrorWebhookIdempotencyExpired       = APIError{Status: http.StatusConflict, Code: "webhook.idempotency_expired", Message: "Idempotency key has expired"}
)

// SetsRetryAfter reports whether a response with this error may carry Retry-After: a fixed delay, or the wait of a
// call told to wait for room.
func (err APIError) SetsRetryAfter() bool {
	return err.RetryAfter > 0 || err.Code == apiErrorMediaCapacityWait.Code
}

func writeAPIError(w http.ResponseWriter, err APIError) {
	if err.RetryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(err.RetryAfter))
	}
	writeError(w, err.Status, err.Code, err.Message)
}
