package httpapi

import (
	"context"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/q9labs/chalk/apps/api/internal/episodechat"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// EpisodeChatService reads an Episode's chat for the Tenant's server.
type EpisodeChatService interface {
	ListMessages(context.Context, episodechat.ListInput) (episodechat.MessagePage, error)
	CreateAttachmentDownloadURL(context.Context, episodechat.DownloadInput) (objectstorage.SignedURL, error)
}

// apiErrorChatAttachmentExpired means the file was shared but is gone for good, so a retry cannot succeed.
var apiErrorChatAttachmentExpired = APIError{Status: http.StatusGone, Code: "chat.attachment_expired", Message: "Chat attachment expired"}

type episodeChatMessageListResponse struct {
	EpisodeID  string                       `json:"episode_id"`
	Messages   []episodeChatMessageResponse `json:"messages"`
	Pagination paginationResponse           `json:"pagination"`
}

type episodeChatMessageResponse struct {
	MessageID   string                          `json:"message_id"`
	Sequence    int64                           `json:"sequence"`
	CreatedAt   string                          `json:"created_at"`
	Sender      episodeChatSenderResponse       `json:"sender"`
	Text        string                          `json:"text"`
	Attachments []episodeChatAttachmentResponse `json:"attachments"`
	Reactions   []episodeChatReactionResponse   `json:"reactions"`
}

type episodeChatSenderResponse struct {
	ParticipantID string  `json:"participant_id"`
	DisplayName   string  `json:"display_name"`
	IdentityKind  string  `json:"identity_kind"`
	ExternalID    *string `json:"external_id"`
}

type episodeChatAttachmentResponse struct {
	AttachmentID string  `json:"attachment_id"`
	FileName     string  `json:"file_name"`
	ContentType  string  `json:"content_type"`
	ByteLength   int64   `json:"byte_length"`
	ExpiresAt    *string `json:"expires_at"`
}

type episodeChatReactionResponse struct {
	Emoji          string   `json:"emoji"`
	ParticipantIDs []string `json:"participant_ids"`
}

type listEpisodeChatMessagesRequest struct {
	TenantID  utilities.ID
	SpaceID   utilities.ID
	EpisodeID utilities.ID
	Page      pagination.PageRequest
}

type createEpisodeChatAttachmentDownloadURLBody struct {
	ExpiresInSeconds int `json:"expires_in_seconds"`
}

type createEpisodeChatAttachmentDownloadURLRequest struct {
	TenantID     utilities.ID
	SpaceID      utilities.ID
	EpisodeID    utilities.ID
	AttachmentID utilities.ID
	Body         createEpisodeChatAttachmentDownloadURLBody
}

type chatAttachmentDownloadURLResponse struct {
	Method        string              `json:"method"`
	URL           string              `json:"url"`
	SignedAt      string              `json:"signed_at"`
	ExpiresAt     string              `json:"expires_at"`
	SignedHeaders map[string][]string `json:"signed_headers"`
}

func episodeChatEndpoints(service EpisodeChatService, authorizer TenantAuthorizer) []RouteEndpoint {
	return []RouteEndpoint{
		listEpisodeChatMessagesEndpoint(service, authorizer),
		createEpisodeChatAttachmentDownloadURLEndpoint(service, authorizer),
	}
}

func listEpisodeChatMessagesEndpoint(service EpisodeChatService, authorizer TenantAuthorizer) Endpoint[listEpisodeChatMessagesRequest, episodeChatMessageListResponse] {
	return Get("/v1/tenants/{tenant_id}/spaces/{space_id}/episodes/{episode_id}/chat/messages", "listEpisodeChatMessages", decodeListEpisodeChatMessagesRequest, func(ctx context.Context, request listEpisodeChatMessagesRequest) (episodeChatMessageListResponse, error) {
		list, err := service.ListMessages(ctx, episodechat.ListInput{TenantID: request.TenantID, SpaceID: request.SpaceID, EpisodeID: request.EpisodeID, Page: request.Page})
		if err != nil {
			return episodeChatMessageListResponse{}, err
		}
		page, err := newPaginationResponse(list.Page)
		if err != nil {
			return episodeChatMessageListResponse{}, err
		}
		result := episodeChatMessageListResponse{EpisodeID: request.EpisodeID.String(), Messages: make([]episodeChatMessageResponse, 0, len(list.Messages)), Pagination: page}
		for _, message := range list.Messages {
			result.Messages = append(result.Messages, newEpisodeChatMessageResponse(message, list.FilesExpireAt))
		}
		return result, nil
	}).Permission(authorizer, readEpisodesPermission).Needs(service).Auth(APIAuthSessionOrBearer).RateLimit(authenticatedReadRateLimit).
		Description("Every chat message of a live or ended Episode, oldest first by sequence, with its sender, text, attached files and reactions. Chalk deletes an Episode's chat seven days after it ends, so copy it before then; each file's expires_at says when it stops being downloadable. Requires episodes:read.").
		Parameters(append([]APIParameterContract{tenantIDParameter(), spaceIDParameter(), episodeIDParameter()}, paginationParameters()...)...).
		Responds(http.StatusOK, "EpisodeChatMessageList", episodeChatMessageListResponse{}).
		Errors(lifecycleReadErrors(apiErrorInvalidSpaceID, apiErrorInvalidEpisodeID, apiErrorInvalidPageSize, apiErrorInvalidCursor, apiErrorEpisodeNotFound, apiErrorRateLimited)...).
		ErrorRules(episodeChatRules)
}

func createEpisodeChatAttachmentDownloadURLEndpoint(service EpisodeChatService, authorizer TenantAuthorizer) Endpoint[createEpisodeChatAttachmentDownloadURLRequest, chatAttachmentDownloadURLResponse] {
	return Post("/v1/tenants/{tenant_id}/spaces/{space_id}/episodes/{episode_id}/chat/attachments/{attachment_id}/download-url", "createEpisodeChatAttachmentDownloadURL", decodeCreateEpisodeChatAttachmentDownloadURLRequest, func(ctx context.Context, request createEpisodeChatAttachmentDownloadURLRequest) (chatAttachmentDownloadURLResponse, error) {
		expiresIn, err := artifactDownloadURLLifetime(request.Body.ExpiresInSeconds)
		if err != nil {
			return chatAttachmentDownloadURLResponse{}, err
		}
		signed, err := service.CreateAttachmentDownloadURL(ctx, episodechat.DownloadInput{
			TenantID: request.TenantID, SpaceID: request.SpaceID, EpisodeID: request.EpisodeID, AttachmentID: request.AttachmentID, ExpiresIn: expiresIn,
		})
		if err != nil {
			return chatAttachmentDownloadURLResponse{}, err
		}
		return chatAttachmentDownloadURLResponse{
			Method: signed.Method, URL: signed.URL, SignedAt: utilities.FormatTimestamp(signed.SignedAt),
			ExpiresAt: utilities.FormatTimestamp(signed.ExpiresAt), SignedHeaders: cloneSignedHeaders(signed),
		}, nil
	}).Permission(authorizer, readEpisodesPermission).Needs(service).Auth(APIAuthSessionOrBearer).RateLimit(authenticatedWriteRateLimit).
		Description("A short-lived signed URL for a file shared in the Episode's chat. A file past its expires_at, or whose stored copy is gone, answers 410 chat.attachment_expired. Requires episodes:read.").
		Parameters(tenantIDParameter(), spaceIDParameter(), episodeIDParameter(), APIParameterContract{Name: "attachment_id", In: "path", Type: "string", Required: true}).
		RequestBody("CreateEpisodeChatAttachmentDownloadURLRequest", createEpisodeChatAttachmentDownloadURLBody{}).
		Responds(http.StatusOK, "ChatAttachmentDownloadURL", chatAttachmentDownloadURLResponse{}).
		Errors(lifecycleReadErrors(apiErrorInvalidRequest, apiErrorInvalidSpaceID, apiErrorInvalidEpisodeID, apiErrorChatAttachmentInvalid, apiErrorInvalidURLExpiration, apiErrorEpisodeNotFound, apiErrorChatAttachmentMissing, apiErrorChatAttachmentExpired, apiErrorChatAttachmentStorage, apiErrorRateLimited)...).
		ErrorRules(episodeChatRules)
}

func decodeListEpisodeChatMessagesRequest(r *http.Request) (listEpisodeChatMessagesRequest, error) {
	tenantID, spaceID, episodeID, err := tenantSpaceEpisodeIDsRequest(r)
	if err != nil {
		return listEpisodeChatMessagesRequest{}, err
	}
	page, err := parsePageRequest(r)
	if err != nil {
		return listEpisodeChatMessagesRequest{}, paginationAPIError(err)
	}
	return listEpisodeChatMessagesRequest{TenantID: tenantID, SpaceID: spaceID, EpisodeID: episodeID, Page: page}, nil
}

func decodeCreateEpisodeChatAttachmentDownloadURLRequest(r *http.Request) (createEpisodeChatAttachmentDownloadURLRequest, error) {
	tenantID, spaceID, episodeID, err := tenantSpaceEpisodeIDsRequest(r)
	if err != nil {
		return createEpisodeChatAttachmentDownloadURLRequest{}, err
	}
	attachmentID, err := utilities.ParseID(chi.URLParam(r, "attachment_id"))
	if err != nil {
		return createEpisodeChatAttachmentDownloadURLRequest{}, apiErrorChatAttachmentInvalid
	}
	body, err := decodeJSONBody[createEpisodeChatAttachmentDownloadURLBody](r)
	if err != nil {
		return createEpisodeChatAttachmentDownloadURLRequest{}, err
	}
	return createEpisodeChatAttachmentDownloadURLRequest{TenantID: tenantID, SpaceID: spaceID, EpisodeID: episodeID, AttachmentID: attachmentID, Body: body}, nil
}

func newEpisodeChatMessageResponse(message episodechat.Message, filesExpireAt *time.Time) episodeChatMessageResponse {
	expiresAt := optionalTimestampString(filesExpireAt)
	response := episodeChatMessageResponse{
		MessageID: message.MessageID.String(), Sequence: message.Sequence, CreatedAt: utilities.FormatTimestamp(message.CreatedAt), Text: message.Text,
		Sender: episodeChatSenderResponse{
			ParticipantID: message.Sender.ParticipantID.String(), DisplayName: message.Sender.DisplayName,
			IdentityKind: message.Sender.IdentityKind, ExternalID: message.Sender.ExternalID,
		},
		Attachments: make([]episodeChatAttachmentResponse, 0, len(message.Attachments)),
		Reactions:   make([]episodeChatReactionResponse, 0, len(message.Reactions)),
	}
	for _, attachment := range message.Attachments {
		response.Attachments = append(response.Attachments, episodeChatAttachmentResponse{
			AttachmentID: attachment.AttachmentID.String(), FileName: attachment.FileName, ContentType: attachment.MIMEType,
			ByteLength: attachment.ByteLength, ExpiresAt: expiresAt,
		})
	}
	for _, reaction := range message.Reactions {
		participantIDs := make([]string, 0, len(reaction.ParticipantIDs))
		for _, participantID := range reaction.ParticipantIDs {
			participantIDs = append(participantIDs, participantID.String())
		}
		response.Reactions = append(response.Reactions, episodeChatReactionResponse{Emoji: reaction.Emoji, ParticipantIDs: participantIDs})
	}
	return response
}

var episodeChatRules = errorRules{
	ruleFor(apiErrorInvalidRequest, episodechat.ErrInvalidInput),
	ruleFor(apiErrorEpisodeNotFound, episodechat.ErrEpisodeNotFound),
	ruleFor(apiErrorInvalidCursor, pagination.ErrInvalidCursor),
	ruleFor(apiErrorChatAttachmentMissing, episodechat.ErrAttachmentNotFound),
	ruleFor(apiErrorChatAttachmentExpired, episodechat.ErrAttachmentExpired),
	ruleFor(apiErrorInvalidURLExpiration, objectstorage.ErrInvalidURLExpiration),
	ruleFor(apiErrorChatAttachmentStorage, objectstorage.ErrStoreUnavailable, objectstorage.ErrProviderFailed),
}
