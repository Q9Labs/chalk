package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/q9labs/chalk/apps/api/internal/artifactpolicy"
	"github.com/q9labs/chalk/apps/api/internal/authentication"
	"github.com/q9labs/chalk/apps/api/internal/authorization"
	"github.com/q9labs/chalk/apps/api/internal/memberships"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

var (
	readSpacesPermission = authorization.TenantPermission{
		Scope:       authentication.ScopeSpacesRead,
		MinimumRole: memberships.RoleObserver,
	}
	writeSpacesPermission = authorization.TenantPermission{
		Scope:       authentication.ScopeSpacesWrite,
		MinimumRole: memberships.RoleCollaborator,
	}
	apiErrorInvalidSpaceArtifactPolicy = APIError{Status: http.StatusBadRequest, Code: "space.invalid_artifact_policy", Message: "Invalid Space Artifact policy"}
)

type SpaceService interface {
	CreateSpace(ctx context.Context, input spaces.CreateSpaceInput) (spaces.Space, error)
	GetSpace(ctx context.Context, tenantID utilities.ID, spaceID utilities.ID) (spaces.Space, error)
	ListSpaces(ctx context.Context, tenantID utilities.ID, page pagination.PageRequest) (spaces.SpaceList, error)
	UpdateSpace(ctx context.Context, tenantID utilities.ID, spaceID utilities.ID, input spaces.UpdateSpaceInput) (spaces.Space, error)
}

type SpaceArchiveService interface {
	ArchiveSpace(ctx context.Context, tenantID utilities.ID, spaceID utilities.ID) (spaces.Space, error)
	RestoreSpace(ctx context.Context, tenantID utilities.ID, spaceID utilities.ID) (spaces.Space, error)
}

type SpaceFilterService interface {
	ListSpacesFiltered(ctx context.Context, tenantID utilities.ID, page pagination.PageRequest, options spaces.ListOptions) (spaces.SpaceList, error)
}

type spaceRoleResponse struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Capabilities []string `json:"capabilities"`
}

type spaceResponse struct {
	TranscriptLanguage            *string                          `json:"transcript_language"`
	ID                            string                           `json:"id"`
	Name                          string                           `json:"name"`
	TenantID                      string                           `json:"tenant_id"`
	Slug                          string                           `json:"slug"`
	MediaPlane                    string                           `json:"media_plane"`
	MediaPlaneSetting             *string                          `json:"media_plane_setting"`
	EffectiveMediaPlane           *string                          `json:"effective_media_plane"`
	RecordingPolicy               artifactpolicy.RecordingMode     `json:"recording_policy"`
	TranscriptionPolicy           artifactpolicy.TranscriptionMode `json:"transcription_policy"`
	Metadata                      any                              `json:"metadata"`
	RecurringPolicy               any                              `json:"recurring_policy"`
	AdmissionPolicy               any                              `json:"admission_policy"`
	DefaultEpisodeDurationSeconds int32                            `json:"default_episode_duration_seconds"`
	MaximumEpisodeDurationSeconds int32                            `json:"maximum_episode_duration_seconds"`
	LingerWindowSeconds           int32                            `json:"linger_window_seconds"`
	ArchivedAt                    *string                          `json:"archived_at,omitempty"`
	Archived                      bool                             `json:"archived"`
	Roles                         []spaceRoleResponse              `json:"roles"`
	CreatedByUserID               *string                          `json:"created_by_user_id"`
	UpdatedAt                     string                           `json:"updated_at"`
	CreatedAt                     string                           `json:"created_at"`
}

type spaceListResponse struct {
	Spaces     []spaceResponse    `json:"spaces"`
	Pagination paginationResponse `json:"pagination"`
}

type createSpaceRequest struct {
	TranscriptLanguage            artifactpolicy.OptionalTranscriptLanguage `json:"transcript_language"`
	Name                          string                                    `json:"name"`
	Slug                          string                                    `json:"slug"`
	MediaPlane                    utilities.OptionalString                  `json:"media_plane"`
	Metadata                      utilities.OptionalJSON                    `json:"metadata"`
	RecurringPolicy               utilities.OptionalJSON                    `json:"recurring_policy"`
	AdmissionPolicy               utilities.OptionalJSON                    `json:"admission_policy"`
	DefaultEpisodeDurationSeconds int32                                     `json:"default_episode_duration_seconds"`
	MaximumEpisodeDurationSeconds int32                                     `json:"maximum_episode_duration_seconds"`
	LingerWindowSeconds           int32                                     `json:"linger_window_seconds"`
	RecordingPolicy               utilities.OptionalString                  `json:"recording_policy"`
	TranscriptionPolicy           utilities.OptionalString                  `json:"transcription_policy"`
}

type updateSpaceRequest struct {
	TranscriptLanguage            artifactpolicy.OptionalTranscriptLanguage `json:"transcript_language"`
	Name                          utilities.OptionalString                  `json:"name"`
	Slug                          utilities.OptionalString                  `json:"slug"`
	MediaPlane                    utilities.OptionalString                  `json:"media_plane"`
	Metadata                      utilities.OptionalJSON                    `json:"metadata"`
	RecurringPolicy               utilities.OptionalJSON                    `json:"recurring_policy"`
	AdmissionPolicy               utilities.OptionalJSON                    `json:"admission_policy"`
	DefaultEpisodeDurationSeconds spaces.OptionalInt32                      `json:"default_episode_duration_seconds"`
	MaximumEpisodeDurationSeconds spaces.OptionalInt32                      `json:"maximum_episode_duration_seconds"`
	LingerWindowSeconds           spaces.OptionalInt32                      `json:"linger_window_seconds"`
	RecordingPolicy               utilities.OptionalString                  `json:"recording_policy"`
	TranscriptionPolicy           utilities.OptionalString                  `json:"transcription_policy"`
}

type createSpaceEndpointRequest struct {
	TenantID   utilities.ID
	RequestKey string
	Body       createSpaceRequest
}

type listSpacesRequest struct {
	TenantID utilities.ID
	Page     pagination.PageRequest
	Options  spaces.ListOptions
}

type getSpaceRequest struct {
	TenantID utilities.ID
	SpaceID  utilities.ID
}

type updateSpaceEndpointRequest struct {
	TenantID utilities.ID
	SpaceID  utilities.ID
	Body     updateSpaceRequest
}

func mountSpaceRoutes(r chi.Router, service SpaceService, authorizer TenantAuthorizer, limits RateLimitOptions) {
	for _, endpoint := range spaceEndpoints(service, authorizer) {
		endpoint.Mount(r, limits)
	}
}

func spaceEndpoints(service SpaceService, authorizer TenantAuthorizer) []RouteEndpoint {
	return []RouteEndpoint{
		createSpaceEndpoint(service, authorizer),
		listSpacesEndpoint(service, authorizer),
		getSpaceEndpoint(service, authorizer),
		updateSpaceEndpoint(service, authorizer),
		archiveSpaceEndpoint(service, authorizer),
		restoreSpaceEndpoint(service, authorizer),
	}
}

func createSpaceEndpoint(service SpaceService, authorizer TenantAuthorizer) Endpoint[createSpaceEndpointRequest, spaceResponse] {
	return Post("/v1/tenants/{tenant_id}/spaces", "/tenants/{tenant_id}/spaces", "createSpace", decodeCreateSpaceRequest, func(ctx context.Context, request createSpaceEndpointRequest) (spaceResponse, error) {
		if service == nil {
			return spaceResponse{}, apiErrorServiceUnavailable
		}
		if err := authorizeTenant(ctx, authorizer, request.TenantID, writeSpacesPermission); err != nil {
			return spaceResponse{}, err
		}

		input, err := request.Body.toCreateInput(request.TenantID, createdByUserID(ctx), request.RequestKey)
		if err != nil {
			return spaceResponse{}, err
		}
		space, err := service.CreateSpace(ctx, input)
		if err != nil {
			return spaceResponse{}, err
		}
		return singleSpaceResponse(ctx, service, request.TenantID, space)
	}).
		Auth(APIAuthSessionOrBearer).
		RateLimit(authenticatedWriteRateLimit).
		Parameters(tenantIDParameter(), idempotencyKeyParameter()).
		RequestBody("CreateSpaceRequest", createSpaceRequest{}).
		Responds(http.StatusCreated, "Space", spaceResponse{}).
		Errors(spaceWriteErrors(apiErrorInvalidRequest, apiErrorInvalidMediaPlane, apiErrorSpaceMediaPlaneNotPermitted, apiErrorInvalidSpaceArtifactPolicy, apiErrorInvalidRequestKey, apiErrorIdempotencyConflict, apiErrorSpaceSlugAlreadyUsed, apiErrorRateLimited)...).
		MapErrors(spaceEndpointAPIError)
}

func listSpacesEndpoint(service SpaceService, authorizer TenantAuthorizer) Endpoint[listSpacesRequest, spaceListResponse] {
	return Get("/v1/tenants/{tenant_id}/spaces", "/tenants/{tenant_id}/spaces", "listSpaces", decodeListSpacesRequest, func(ctx context.Context, request listSpacesRequest) (spaceListResponse, error) {
		if service == nil {
			return spaceListResponse{}, apiErrorServiceUnavailable
		}
		if err := authorizeTenant(ctx, authorizer, request.TenantID, readSpacesPermission); err != nil {
			return spaceListResponse{}, err
		}

		var list spaces.SpaceList
		var err error
		if filtered, ok := service.(SpaceFilterService); ok && request.Options != (spaces.ListOptions{}) {
			list, err = filtered.ListSpacesFiltered(ctx, request.TenantID, request.Page, request.Options)
		} else {
			list, err = service.ListSpaces(ctx, request.TenantID, request.Page)
		}
		if err != nil {
			return spaceListResponse{}, err
		}
		return newSpaceListResponse(ctx, service, request.TenantID, list)
	}).
		Auth(APIAuthSessionOrBearer).
		Responds(http.StatusOK, "SpaceList", spaceListResponse{}).
		Parameters(append([]APIParameterContract{tenantIDParameter(), {Name: "archived", In: "query", Type: "boolean", Required: false}, {Name: "order", In: "query", Type: "string", Required: false, Enum: []string{string(spaces.ListOrderCreated), string(spaces.ListOrderActive)}}}, paginationParameters()...)...).
		Errors(spaceReadErrors(apiErrorInvalidPageSize, apiErrorInvalidCursor, apiErrorInvalidSpaceArchiveFilter, apiErrorInvalidSpaceOrder)...).
		MapErrors(spaceEndpointAPIError)
}

func getSpaceEndpoint(service SpaceService, authorizer TenantAuthorizer) Endpoint[getSpaceRequest, spaceResponse] {
	return Get("/v1/tenants/{tenant_id}/spaces/{space_id}", "/tenants/{tenant_id}/spaces/{space_id}", "getSpace", decodeGetSpaceRequest, func(ctx context.Context, request getSpaceRequest) (spaceResponse, error) {
		if service == nil {
			return spaceResponse{}, apiErrorServiceUnavailable
		}
		if err := authorizeTenant(ctx, authorizer, request.TenantID, readSpacesPermission); err != nil {
			return spaceResponse{}, err
		}

		space, err := service.GetSpace(ctx, request.TenantID, request.SpaceID)
		if err != nil {
			return spaceResponse{}, err
		}
		return singleSpaceResponse(ctx, service, request.TenantID, space)
	}).
		Auth(APIAuthSessionOrBearer).
		Parameters(tenantIDParameter(), spaceIDParameter()).
		Responds(http.StatusOK, "Space", spaceResponse{}).
		Errors(spaceReadErrors(apiErrorInvalidSpaceID, apiErrorSpaceNotFound)...).
		MapErrors(spaceEndpointAPIError)
}

func updateSpaceEndpoint(service SpaceService, authorizer TenantAuthorizer) Endpoint[updateSpaceEndpointRequest, spaceResponse] {
	return Patch("/v1/tenants/{tenant_id}/spaces/{space_id}", "/tenants/{tenant_id}/spaces/{space_id}", "updateSpace", decodeUpdateSpaceRequest, func(ctx context.Context, request updateSpaceEndpointRequest) (spaceResponse, error) {
		if service == nil {
			return spaceResponse{}, apiErrorServiceUnavailable
		}
		if err := authorizeTenant(ctx, authorizer, request.TenantID, writeSpacesPermission); err != nil {
			return spaceResponse{}, err
		}

		input, err := request.Body.toUpdateInput()
		if err != nil {
			return spaceResponse{}, err
		}
		space, err := service.UpdateSpace(ctx, request.TenantID, request.SpaceID, input)
		if err != nil {
			return spaceResponse{}, err
		}
		return singleSpaceResponse(ctx, service, request.TenantID, space)
	}).
		Auth(APIAuthSessionOrBearer).
		RateLimit(authenticatedWriteRateLimit).
		Parameters(tenantIDParameter(), spaceIDParameter()).
		RequestBody("UpdateSpaceRequest", updateSpaceRequest{}).
		Responds(http.StatusOK, "Space", spaceResponse{}).
		Errors(spaceWriteErrors(apiErrorInvalidRequest, apiErrorInvalidMediaPlane, apiErrorSpaceMediaPlaneNotPermitted, apiErrorInvalidSpaceID, apiErrorInvalidSpaceArtifactPolicy, apiErrorSpaceSlugAlreadyUsed, apiErrorSpaceNotFound, apiErrorRateLimited)...).
		MapErrors(spaceEndpointAPIError)
}

func archiveSpaceEndpoint(service SpaceService, authorizer TenantAuthorizer) Endpoint[getSpaceRequest, spaceResponse] {
	return Post("/v1/tenants/{tenant_id}/spaces/{space_id}/archive", "/tenants/{tenant_id}/spaces/{space_id}/archive", "archiveSpace", decodeGetSpaceRequest, func(ctx context.Context, request getSpaceRequest) (spaceResponse, error) {
		archive, ok := service.(SpaceArchiveService)
		if !ok {
			return spaceResponse{}, apiErrorServiceUnavailable
		}
		if err := authorizeTenant(ctx, authorizer, request.TenantID, writeSpacesPermission); err != nil {
			return spaceResponse{}, err
		}
		space, err := archive.ArchiveSpace(ctx, request.TenantID, request.SpaceID)
		if err != nil {
			return spaceResponse{}, err
		}
		return singleSpaceResponse(ctx, service, request.TenantID, space)
	}).Auth(APIAuthSessionOrBearer).RateLimit(authenticatedWriteRateLimit).
		Parameters(tenantIDParameter(), spaceIDParameter()).Responds(http.StatusOK, "Space", spaceResponse{}).
		Errors(spaceWriteErrors(apiErrorInvalidSpaceID, apiErrorSpaceNotFound, apiErrorRateLimited)...).MapErrors(spaceEndpointAPIError)
}

func restoreSpaceEndpoint(service SpaceService, authorizer TenantAuthorizer) Endpoint[getSpaceRequest, spaceResponse] {
	return Post("/v1/tenants/{tenant_id}/spaces/{space_id}/restore", "/tenants/{tenant_id}/spaces/{space_id}/restore", "restoreSpace", decodeGetSpaceRequest, func(ctx context.Context, request getSpaceRequest) (spaceResponse, error) {
		restore, ok := service.(SpaceArchiveService)
		if !ok {
			return spaceResponse{}, apiErrorServiceUnavailable
		}
		if err := authorizeTenant(ctx, authorizer, request.TenantID, writeSpacesPermission); err != nil {
			return spaceResponse{}, err
		}
		space, err := restore.RestoreSpace(ctx, request.TenantID, request.SpaceID)
		if err != nil {
			return spaceResponse{}, err
		}
		return singleSpaceResponse(ctx, service, request.TenantID, space)
	}).Auth(APIAuthSessionOrBearer).RateLimit(authenticatedWriteRateLimit).
		Parameters(tenantIDParameter(), spaceIDParameter()).Responds(http.StatusOK, "Space", spaceResponse{}).
		Errors(spaceWriteErrors(apiErrorInvalidSpaceID, apiErrorSpaceNotFound, apiErrorRateLimited)...).MapErrors(spaceEndpointAPIError)
}

func decodeCreateSpaceRequest(r *http.Request) (createSpaceEndpointRequest, error) {
	tenantID, err := tenantIDRequest(r)
	if err != nil {
		return createSpaceEndpointRequest{}, err
	}
	body, err := decodeJSONBody[createSpaceRequest](r)
	if err != nil {
		return createSpaceEndpointRequest{}, err
	}
	requestKey := r.Header.Get(idempotencyKeyHeader)
	if strings.TrimSpace(requestKey) == "" {
		return createSpaceEndpointRequest{}, apiErrorInvalidRequestKey
	}
	return createSpaceEndpointRequest{TenantID: tenantID, RequestKey: requestKey, Body: body}, nil
}

func decodeListSpacesRequest(r *http.Request) (listSpacesRequest, error) {
	tenantID, err := tenantIDRequest(r)
	if err != nil {
		return listSpacesRequest{}, err
	}
	page, err := parsePageRequest(r)
	if err != nil {
		return listSpacesRequest{}, paginationAPIError(err)
	}
	archived, err := optionalArchivedQuery(r)
	if err != nil {
		return listSpacesRequest{}, err
	}
	order, err := spaceOrderQuery(r)
	if err != nil {
		return listSpacesRequest{}, err
	}
	return listSpacesRequest{TenantID: tenantID, Page: page, Options: spaces.ListOptions{Archived: archived, Order: order}}, nil
}

// spaceOrderQuery reads `order`. Leaving it out or asking for `created` keeps the newest-first order older callers rely on.
func spaceOrderQuery(r *http.Request) (spaces.ListOrder, error) {
	switch raw := strings.TrimSpace(r.URL.Query().Get("order")); spaces.ListOrder(raw) {
	case "", spaces.ListOrderCreated:
		return "", nil
	case spaces.ListOrderActive:
		return spaces.ListOrderActive, nil
	default:
		return "", apiErrorInvalidSpaceOrder
	}
}

func optionalArchivedQuery(r *http.Request) (*bool, error) {
	raw := strings.TrimSpace(r.URL.Query().Get("archived"))
	if raw == "" {
		return nil, nil
	}
	value, err := strconv.ParseBool(raw)
	if err != nil {
		return nil, apiErrorInvalidSpaceArchiveFilter
	}
	return &value, nil
}

func decodeGetSpaceRequest(r *http.Request) (getSpaceRequest, error) {
	tenantID, spaceID, err := tenantSpaceIDsRequest(r)
	if err != nil {
		return getSpaceRequest{}, err
	}
	return getSpaceRequest{TenantID: tenantID, SpaceID: spaceID}, nil
}

func decodeUpdateSpaceRequest(r *http.Request) (updateSpaceEndpointRequest, error) {
	tenantID, spaceID, err := tenantSpaceIDsRequest(r)
	if err != nil {
		return updateSpaceEndpointRequest{}, err
	}
	body, err := decodeJSONBody[updateSpaceRequest](r)
	if err != nil {
		return updateSpaceEndpointRequest{}, err
	}
	return updateSpaceEndpointRequest{TenantID: tenantID, SpaceID: spaceID, Body: body}, nil
}

func tenantSpaceIDsRequest(r *http.Request) (utilities.ID, utilities.ID, error) {
	tenantID, err := tenantIDRequest(r)
	if err != nil {
		return utilities.ID{}, utilities.ID{}, err
	}
	spaceID, err := spaceIDRequest(r)
	if err != nil {
		return utilities.ID{}, utilities.ID{}, err
	}
	return tenantID, spaceID, nil
}

func spaceReadErrors(extra ...APIError) []APIError {
	return append([]APIError{
		apiErrorUnauthenticated,
		apiErrorForbidden,
		apiErrorServiceUnavailable,
		apiErrorInvalidTenantID,
		apiErrorInternal,
	}, extra...)
}

func spaceWriteErrors(extra ...APIError) []APIError {
	return append([]APIError{
		apiErrorUnauthenticated,
		apiErrorForbidden,
		apiErrorServiceUnavailable,
		apiErrorInvalidTenantID,
		apiErrorInternal,
	}, extra...)
}

func spaceEndpointAPIError(err error) (APIError, bool) {
	if apiErr, ok := spaceServiceAPIError(err); ok {
		return apiErr, true
	}
	return authorizationAPIError(err), true
}

func spaceServiceAPIError(err error) (APIError, bool) {
	switch {
	case err == nil:
		return APIError{}, false
	case errors.Is(err, spaces.ErrInvalidTenantID):
		return apiErrorInvalidTenantID, true
	case errors.Is(err, spaces.ErrInvalidSpaceID):
		return apiErrorInvalidSpaceID, true
	case errors.Is(err, spaces.ErrInvalidSpaceName):
		return apiErrorInvalidSpaceName, true
	case errors.Is(err, spaces.ErrInvalidSpaceSlug):
		return apiErrorInvalidSpaceSlug, true
	case errors.Is(err, spaces.ErrInvalidMediaPlane):
		return apiErrorInvalidMediaPlane, true
	case errors.Is(err, spaces.ErrMediaPlaneNotPermitted):
		return apiErrorSpaceMediaPlaneNotPermitted, true
	case errors.Is(err, spaces.ErrInvalidAdmissionPolicy),
		errors.Is(err, spaces.ErrInvalidEpisodeDuration),
		errors.Is(err, spaces.ErrInvalidEpisodeCeiling),
		errors.Is(err, spaces.ErrInvalidLingerWindow),
		errors.Is(err, spaces.ErrInvalidSpaceField):
		return apiErrorInvalidSpaceField, true
	case errors.Is(err, spaces.ErrInvalidRecordingPolicy),
		errors.Is(err, spaces.ErrInvalidTranscriptionPolicy):
		return apiErrorInvalidSpaceArtifactPolicy, true
	case errors.Is(err, spaces.ErrSpaceNotFound):
		return apiErrorSpaceNotFound, true
	case errors.Is(err, spaces.ErrSpaceSlugAlreadyUsed):
		return apiErrorSpaceSlugAlreadyUsed, true
	case errors.Is(err, spaces.ErrInvalidRequestKey):
		return apiErrorInvalidRequestKey, true
	case errors.Is(err, spaces.ErrIdempotencyConflict):
		return apiErrorIdempotencyConflict, true
	default:
		return APIError{}, false
	}
}

// SpacePlaneService reports the plane a new Episode would start on in each Space.
type SpacePlaneService interface {
	EffectiveMediaPlanes(ctx context.Context, tenantID utilities.ID, list []spaces.Space) ([]*spaces.MediaPlaneProvider, error)
}

func newSpaceListResponse(ctx context.Context, service SpaceService, tenantID utilities.ID, list spaces.SpaceList) (spaceListResponse, error) {
	page, err := newPaginationResponse(list.Page)
	if err != nil {
		return spaceListResponse{}, err
	}
	responses, err := newSpaceResponses(ctx, service, tenantID, list.Spaces)
	if err != nil {
		return spaceListResponse{}, err
	}
	return spaceListResponse{Spaces: responses, Pagination: page}, nil
}

func singleSpaceResponse(ctx context.Context, service SpaceService, tenantID utilities.ID, space spaces.Space) (spaceResponse, error) {
	responses, err := newSpaceResponses(ctx, service, tenantID, []spaces.Space{space})
	if err != nil {
		return spaceResponse{}, err
	}
	return responses[0], nil
}

func newSpaceResponses(ctx context.Context, service SpaceService, tenantID utilities.ID, list []spaces.Space) ([]spaceResponse, error) {
	effective := make([]*spaces.MediaPlaneProvider, len(list))
	if planes, ok := service.(SpacePlaneService); ok {
		var err error
		if effective, err = planes.EffectiveMediaPlanes(ctx, tenantID, list); err != nil {
			return nil, err
		}
	}
	responses := make([]spaceResponse, 0, len(list))
	for i, space := range list {
		response := newSpaceResponse(space)
		response.EffectiveMediaPlane = planeString(effective[i])
		responses = append(responses, response)
	}
	return responses, nil
}

func planeString(plane *spaces.MediaPlaneProvider) *string {
	if plane == nil {
		return nil
	}
	value := string(*plane)
	return &value
}

func newSpaceResponse(space spaces.Space) spaceResponse {
	roles := make([]spaceRoleResponse, 0, len(space.Roles))
	for _, role := range space.Roles {
		roles = append(roles, spaceRoleResponse{ID: role.ID.String(), Name: role.Name, Capabilities: append([]string{}, role.Capabilities...)})
	}
	return spaceResponse{
		ID:                            space.ID.String(),
		Name:                          space.Name,
		TenantID:                      space.TenantID.String(),
		Slug:                          space.Slug,
		MediaPlane:                    space.MediaPlane,
		MediaPlaneSetting:             planeString(space.MediaPlaneSetting),
		RecordingPolicy:               space.RecordingPolicy,
		TranscriptionPolicy:           space.TranscriptionPolicy,
		TranscriptLanguage:            transcriptLanguageString(space.TranscriptLanguage),
		Metadata:                      rawJSONValue(space.Metadata),
		RecurringPolicy:               rawJSONValue(space.RecurringPolicy),
		AdmissionPolicy:               rawJSONValue(space.AdmissionPolicy),
		DefaultEpisodeDurationSeconds: space.DefaultEpisodeDurationSeconds,
		MaximumEpisodeDurationSeconds: space.MaximumEpisodeDurationSeconds,
		LingerWindowSeconds:           space.LingerWindowSeconds,
		ArchivedAt:                    optionalTimestampString(space.ArchivedAt),
		Archived:                      space.ArchivedAt != nil,
		Roles:                         roles,
		CreatedByUserID:               optionalIDString(space.CreatedByUserID),
		UpdatedAt:                     utilities.FormatTimestamp(space.UpdatedAt),
		CreatedAt:                     utilities.FormatTimestamp(space.CreatedAt),
	}
}

func (request createSpaceRequest) toCreateInput(tenantID utilities.ID, userID utilities.ID, requestKey string) (spaces.CreateSpaceInput, error) {
	mediaPlane := ""
	if request.MediaPlane.Value != nil {
		mediaPlane = *request.MediaPlane.Value
	}
	recordingPolicy, recordingPolicySet, err := parseRecordingPolicy(request.RecordingPolicy)
	if err != nil {
		return spaces.CreateSpaceInput{}, err
	}
	transcriptionPolicy, transcriptionPolicySet, err := parseTranscriptionPolicy(request.TranscriptionPolicy)
	if err != nil {
		return spaces.CreateSpaceInput{}, err
	}
	var recordingPolicyValue artifactpolicy.RecordingMode
	if recordingPolicy != nil {
		recordingPolicyValue = *recordingPolicy
	}
	var transcriptionPolicyValue artifactpolicy.TranscriptionMode
	if transcriptionPolicy != nil {
		transcriptionPolicyValue = *transcriptionPolicy
	}
	return spaces.CreateSpaceInput{
		Name:                          request.Name,
		TenantID:                      tenantID,
		Slug:                          request.Slug,
		MediaPlane:                    mediaPlane,
		MediaPlaneSet:                 request.MediaPlane.Set,
		Metadata:                      request.Metadata.Value,
		RecurringPolicy:               request.RecurringPolicy.Value,
		AdmissionPolicy:               request.AdmissionPolicy.Value,
		DefaultEpisodeDurationSeconds: request.DefaultEpisodeDurationSeconds,
		MaximumEpisodeDurationSeconds: request.MaximumEpisodeDurationSeconds,
		LingerWindowSeconds:           request.LingerWindowSeconds,
		RecordingPolicy:               recordingPolicyValue,
		RecordingPolicySet:            recordingPolicySet,
		TranscriptionPolicy:           transcriptionPolicyValue,
		TranscriptLanguage:            request.TranscriptLanguage.Value,
		TranscriptionPolicySet:        transcriptionPolicySet,
		CreatedByUserID:               userID,
		RequestKey:                    requestKey,
	}, nil
}

func (request updateSpaceRequest) toUpdateInput() (spaces.UpdateSpaceInput, error) {
	recordingPolicy, recordingPolicySet, err := parseRecordingPolicy(request.RecordingPolicy)
	if err != nil {
		return spaces.UpdateSpaceInput{}, err
	}
	transcriptionPolicy, transcriptionPolicySet, err := parseTranscriptionPolicy(request.TranscriptionPolicy)
	if err != nil {
		return spaces.UpdateSpaceInput{}, err
	}
	return spaces.UpdateSpaceInput{
		Name:                          request.Name,
		Slug:                          request.Slug,
		MediaPlane:                    request.MediaPlane,
		Metadata:                      request.Metadata,
		RecurringPolicy:               request.RecurringPolicy,
		AdmissionPolicy:               request.AdmissionPolicy,
		DefaultEpisodeDurationSeconds: request.DefaultEpisodeDurationSeconds,
		MaximumEpisodeDurationSeconds: request.MaximumEpisodeDurationSeconds,
		LingerWindowSeconds:           request.LingerWindowSeconds,
		RecordingPolicy:               spaces.OptionalRecordingPolicy{Set: recordingPolicySet, Value: recordingPolicy},
		TranscriptionPolicy:           spaces.OptionalTranscriptionPolicy{Set: transcriptionPolicySet, Value: transcriptionPolicy},
		TranscriptLanguage:            request.TranscriptLanguage,
	}, nil
}

func parseRecordingPolicy(value utilities.OptionalString) (*artifactpolicy.RecordingMode, bool, error) {
	if !value.Set {
		return nil, false, nil
	}
	if value.Value == nil {
		return nil, true, spaces.ErrInvalidRecordingPolicy
	}
	mode := artifactpolicy.RecordingMode(strings.TrimSpace(*value.Value))
	if err := mode.Validate(); err != nil {
		return nil, true, spaces.ErrInvalidRecordingPolicy
	}
	return &mode, true, nil
}

func parseTranscriptionPolicy(value utilities.OptionalString) (*artifactpolicy.TranscriptionMode, bool, error) {
	if !value.Set {
		return nil, false, nil
	}
	if value.Value == nil {
		return nil, true, spaces.ErrInvalidTranscriptionPolicy
	}
	mode := artifactpolicy.TranscriptionMode(strings.TrimSpace(*value.Value))
	if err := mode.Validate(); err != nil {
		return nil, true, spaces.ErrInvalidTranscriptionPolicy
	}
	return &mode, true, nil
}

func createdByUserID(ctx context.Context) utilities.ID {
	principal, ok := authentication.PrincipalFromContext(ctx)
	if !ok || principal.Kind != authentication.PrincipalUser {
		return utilities.ID{}
	}
	return principal.UserID
}

func transcriptLanguageString(mode *artifactpolicy.TranscriptLanguage) *string {
	if mode == nil {
		return nil
	}
	value := mode.String()
	return &value
}
