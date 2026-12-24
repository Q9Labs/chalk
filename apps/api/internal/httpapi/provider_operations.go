package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/providerbridge"
	"github.com/q9labs/chalk/apps/api/internal/provideroperations"
	"github.com/q9labs/chalk/apps/api/internal/tenantlimits"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

const providerOperationBodyLimit = 16 * 1024

type ProviderBridgeService interface {
	Execute(context.Context, provideroperations.OperationInput) (providerbridge.Result, error)
	LatestObservation(context.Context, utilities.ID, utilities.ID) ([]provideroperations.Observation, error)
	Ready(context.Context) error
}

type SyncPeerVerifier interface {
	Verify(*http.Request) error
}

type providerOperationRequest struct {
	Effect                provideroperations.Effect            `json:"effect"`
	TenantID              string                               `json:"tenant_id"`
	EpisodeID             string                               `json:"episode_id"`
	ParticipantID         *string                              `json:"participant_id,omitempty"`
	ParticipantGeneration *int64                               `json:"participant_generation,omitempty"`
	PublicationSource     *mediaplane.PublicationSource        `json:"publication_source,omitempty"`
	ControlRevision       *int64                               `json:"control_revision,omitempty"`
	RecordingID           *string                              `json:"recording_id,omitempty"`
	RecordingReservation  *providerRecordingReservationRequest `json:"recording_reservation,omitempty"`
}

type providerRecordingReservationRequest struct {
	SpaceID               string `json:"space_id"`
	ParticipantCount      int    `json:"participant_count"`
	MaxDurationSeconds    int    `json:"max_duration_seconds"`
	InputBitrateBPS       int64  `json:"input_bitrate_bps"`
	PolicySnapshotVersion string `json:"policy_snapshot_version"`
}

type providerOperationResponse struct {
	OperationID string                     `json:"operation_id"`
	Effect      provideroperations.Effect  `json:"effect"`
	Outcome     provideroperations.Outcome `json:"outcome"`
	Reason      string                     `json:"reason,omitempty"`
}

type providerObservationResponse struct {
	Incarnation  int64                         `json:"incarnation"`
	Sequence     int64                         `json:"sequence"`
	Publications []providerPublicationResponse `json:"publications"`
}

type providerPublicationResponse struct {
	ParticipantID string                       `json:"participant_id"`
	Source        mediaplane.PublicationSource `json:"source"`
	Enabled       bool                         `json:"enabled"`
	PublicationID *string                      `json:"publication_id"`
}

// providerObservationPageResponse holds the newest observation, or none. There is never a next page: Sync's v1 contract
// requires both fields, so they stay false and null.
type providerObservationPageResponse struct {
	Observations []providerObservationResponse `json:"observations"`
	HasMore      bool                          `json:"has_more"`
	NextCursor   *struct{}                     `json:"next_cursor"`
}

// NewProviderBridgeHandler returns the complete private v1 contract without
// mounting it on the public API listener. The composition root must expose it
// only through a mutually authenticated private listener.
func NewProviderBridgeHandler(service ProviderBridgeService, verifier SyncPeerVerifier) http.Handler {
	router := chi.NewRouter()
	router.Use(requireSyncPeer(verifier))
	var operation, observations, readiness http.HandlerFunc = unavailableProviderBridge, unavailableProviderBridge, unavailableProviderBridge
	if service != nil {
		operation = handleProviderOperation(service)
		observations = handleProviderObservations(service)
		readiness = handleProviderBridgeReadiness(service)
	}
	router.Post("/internal/v1/sync/provider-operations/{operation_id}", operation)
	router.Get("/internal/v1/sync/media-observations", observations)
	router.Get("/internal/v1/sync/provider-bridge/ready", readiness)
	return router
}

func unavailableProviderBridge(w http.ResponseWriter, _ *http.Request) {
	writeError(w, http.StatusServiceUnavailable, "service.unavailable", "Service is unavailable")
}

func handleProviderBridgeReadiness(service ProviderBridgeService) http.HandlerFunc {
	return func(w http.ResponseWriter, request *http.Request) {
		if service.Ready(request.Context()) != nil {
			writeError(w, http.StatusServiceUnavailable, "service.unavailable", "Service is unavailable")
			return
		}
		writeJSON(w, http.StatusOK, struct {
			Status string `json:"status"`
		}{Status: "ready"})
	}
}

func requireSyncPeer(verifier SyncPeerVerifier) func(http.Handler) http.Handler {
	if verifier == nil {
		return func(http.Handler) http.Handler { return http.HandlerFunc(unavailableProviderBridge) }
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
			if err := verifier.Verify(request); err != nil {
				writeError(w, http.StatusUnauthorized, "sync.unauthorized", "Sync authentication required")
				return
			}
			next.ServeHTTP(w, request)
		})
	}
}

func handleProviderOperation(service ProviderBridgeService) http.HandlerFunc {
	return func(w http.ResponseWriter, request *http.Request) {
		body, err := decodeProviderOperationBody(w, request)
		if err != nil {
			writeProviderBridgeError(w, err)
			return
		}
		input, err := providerOperationInput(chi.URLParam(request, "operation_id"), body)
		if err != nil {
			writeProviderBridgeError(w, err)
			return
		}

		result, err := service.Execute(request.Context(), input)
		if err != nil {
			writeProviderBridgeError(w, err)
			return
		}
		if result.Outcome == provideroperations.OutcomeTerminalFailure && result.Reason == tenantlimits.RecordingLimitReason {
			// Sync decodes the top-level reason on non-2xx bridge responses.
			writeJSON(w, apiErrorTenantRecordingLimit.Status, map[string]any{
				"error":  map[string]string{"code": apiErrorTenantRecordingLimit.Code, "message": apiErrorTenantRecordingLimit.Message},
				"reason": result.Reason,
			})
			return
		}
		writeJSON(w, http.StatusOK, newProviderOperationResponse(result))
	}
}

func handleProviderObservations(service ProviderBridgeService) http.HandlerFunc {
	return func(w http.ResponseWriter, request *http.Request) {
		query := request.URL.Query()
		tenantID, err := utilities.ParseID(query.Get("tenant_id"))
		if err != nil {
			writeProviderBridgeError(w, provideroperations.ErrInvalidTenantID)
			return
		}
		episodeID, err := utilities.ParseID(query.Get("episode_id"))
		if err != nil {
			writeProviderBridgeError(w, provideroperations.ErrInvalidEpisodeID)
			return
		}
		observations, err := service.LatestObservation(request.Context(), tenantID, episodeID)
		if err != nil {
			writeProviderBridgeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, newProviderObservationPageResponse(observations))
	}
}

func decodeProviderOperationBody(w http.ResponseWriter, request *http.Request) (providerOperationRequest, error) {
	request.Body = http.MaxBytesReader(w, request.Body, providerOperationBodyLimit)
	decoder := json.NewDecoder(request.Body)
	decoder.DisallowUnknownFields()
	var body providerOperationRequest
	if err := decoder.Decode(&body); err != nil {
		return providerOperationRequest{}, errors.Join(provideroperations.ErrInvalidEffect, err)
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return providerOperationRequest{}, errors.Join(
			provideroperations.ErrInvalidEffect,
			errors.New("provider operation body must contain one JSON value"),
		)
	}
	return body, nil
}

func providerOperationInput(operationID string, body providerOperationRequest) (provideroperations.OperationInput, error) {
	tenantID, err := utilities.ParseID(body.TenantID)
	if err != nil {
		return provideroperations.OperationInput{}, provideroperations.ErrInvalidTenantID
	}
	episodeID, err := utilities.ParseID(body.EpisodeID)
	if err != nil {
		return provideroperations.OperationInput{}, provideroperations.ErrInvalidEpisodeID
	}

	input := provideroperations.OperationInput{
		OperationID: operationID,
		Effect:      body.Effect,
		TenantID:    tenantID,
		EpisodeID:   episodeID,
	}
	if body.ParticipantID != nil {
		participantID, parseErr := utilities.ParseID(*body.ParticipantID)
		if parseErr != nil {
			return provideroperations.OperationInput{}, provideroperations.ErrInvalidParticipantID
		}
		input.ParticipantID = participantID
	}
	if body.ParticipantGeneration != nil {
		input.ParticipantGeneration = *body.ParticipantGeneration
	}
	if body.PublicationSource != nil {
		input.PublicationSource = *body.PublicationSource
	}
	if body.ControlRevision != nil {
		input.ControlRevision = *body.ControlRevision
	}
	if body.RecordingID != nil {
		recordingID, parseErr := utilities.ParseID(*body.RecordingID)
		if parseErr != nil {
			return provideroperations.OperationInput{}, provideroperations.ErrInvalidRecordingID
		}
		input.RecordingID = recordingID
	}
	if body.RecordingReservation != nil {
		spaceID, parseErr := utilities.ParseID(body.RecordingReservation.SpaceID)
		if parseErr != nil {
			return provideroperations.OperationInput{}, provideroperations.ErrInvalidRecordingReservation
		}
		input.RecordingReservation = &provideroperations.RecordingReservation{
			SpaceID:               spaceID,
			ParticipantCount:      body.RecordingReservation.ParticipantCount,
			MaxDurationSeconds:    body.RecordingReservation.MaxDurationSeconds,
			InputBitrateBPS:       body.RecordingReservation.InputBitrateBPS,
			PolicySnapshotVersion: body.RecordingReservation.PolicySnapshotVersion,
		}
	}
	_, err = input.Canonicalize()
	return input, err
}

func newProviderOperationResponse(result providerbridge.Result) providerOperationResponse {
	return providerOperationResponse{
		OperationID: result.OperationID,
		Effect:      result.Effect,
		Outcome:     result.Outcome,
		Reason:      result.Reason,
	}
}

func newProviderObservationPageResponse(observations []provideroperations.Observation) providerObservationPageResponse {
	response := providerObservationPageResponse{Observations: make([]providerObservationResponse, 0, len(observations))}
	for _, observation := range observations {
		publications := make([]providerPublicationResponse, 0, len(observation.Publications))
		for _, publication := range observation.Publications {
			var publicationID *string
			if publication.PublicationID != "" {
				value := publication.PublicationID
				publicationID = &value
			}
			publications = append(publications, providerPublicationResponse{
				ParticipantID: publication.ParticipantID.String(),
				Source:        publication.Source,
				Enabled:       publication.Enabled,
				PublicationID: publicationID,
			})
		}
		response.Observations = append(response.Observations, providerObservationResponse{
			Incarnation:  observation.Incarnation,
			Sequence:     observation.Sequence,
			Publications: publications,
		})
	}
	return response
}

func writeProviderBridgeError(w http.ResponseWriter, err error) {
	var maxBytesError *http.MaxBytesError
	switch {
	case errors.As(err, &maxBytesError):
		writeError(w, http.StatusRequestEntityTooLarge, "request.payload_too_large", "Request body is too large")
	case errors.Is(err, providerbridge.ErrUnavailable):
		writeError(w, http.StatusServiceUnavailable, "service.unavailable", "Service is unavailable")
	case errors.Is(err, providerbridge.ErrInvalidProviderResult):
		writeError(w, http.StatusBadGateway, "provider.unavailable", "Provider result is unavailable")
	case errors.Is(err, provideroperations.ErrInvalidOperationID),
		errors.Is(err, provideroperations.ErrInvalidEffect),
		errors.Is(err, provideroperations.ErrInvalidTenantID),
		errors.Is(err, provideroperations.ErrInvalidEpisodeID),
		errors.Is(err, provideroperations.ErrInvalidParticipantID),
		errors.Is(err, provideroperations.ErrInvalidParticipantGeneration),
		errors.Is(err, provideroperations.ErrInvalidPublicationSource),
		errors.Is(err, provideroperations.ErrInvalidControlRevision),
		errors.Is(err, provideroperations.ErrInvalidRecordingID),
		errors.Is(err, provideroperations.ErrInvalidRecordingReservation),
		errors.Is(err, provideroperations.ErrInvalidObservationCursor):
		writeError(w, http.StatusBadRequest, "provider.invalid_contract", "Invalid provider bridge request")
	default:
		writeError(w, http.StatusInternalServerError, "internal.error", "Internal server error")
	}
}
