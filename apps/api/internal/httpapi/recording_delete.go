package httpapi

import (
	"context"
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/authentication"
	"github.com/q9labs/chalk/apps/api/internal/authorization"
	"github.com/q9labs/chalk/apps/api/internal/memberships"
)

var deleteRecordingsPermission = authorization.TenantPermission{
	Scope:            authentication.ScopeRecordingsDelete,
	AdditionalScopes: []authentication.Scope{authentication.ScopeTranscriptionsDelete},
	MinimumRole:      memberships.RoleCollaborator,
}

func deleteRecordingEndpoint(service RecordingService, authorizer TenantAuthorizer) Endpoint[getRecordingRequest, struct{}] {
	return Delete("/v1/tenants/{tenant_id}/recordings/{recording_id}", "deleteRecording", decodeGetRecordingRequest, func(ctx context.Context, request getRecordingRequest) (struct{}, error) {
		if err := service.Delete(ctx, request.TenantID, request.RecordingID, recordingDeleteActor(ctx)); err != nil {
			return struct{}{}, err
		}
		return struct{}{}, nil
	}).Description("Permanently deletes one recording and every transcript derived from it. Credentials need both recordings:delete and transcriptions:delete. The operation is idempotent. It tombstones the recording, deletes every recording-owned export, rendition and transcript object, then emits recording.deleted and transcript.deleted only after that object cleanup is complete; until object deletion finishes, a replayed DELETE continues the same cleanup. Outstanding signed download URLs stop resolving when their object is deleted because object storage cannot revoke a signed URL before expiry. A recording with active capture, export or transcription work is rejected with recording.delete_conflict instead of being cancelled. Only a tombstone with the deleting credential and deletion time remains.").Needs(service).Permission(authorizer, deleteRecordingsPermission).Auth(APIAuthSessionOrBearer).RateLimit(authenticatedWriteRateLimit).Parameters(tenantIDParameter(), recordingIDParameter()).RespondsNoBody(http.StatusNoContent).Errors(recordingReadErrors(apiErrorInvalidRecordingID, apiErrorRecordingNotFound, apiErrorRecordingDeleteConflict, apiErrorRateLimited)...).ErrorRules(recordingRules, objectStorageRules)
}

func recordingDeleteActor(ctx context.Context) string {
	principal, ok := authentication.PrincipalFromContext(ctx)
	if !ok {
		return "unknown"
	}
	switch principal.Kind {
	case authentication.PrincipalUser:
		return "user:" + principal.UserID.String()
	case authentication.PrincipalAPIKey:
		return "api_key:" + principal.APIKeyID.String()
	case authentication.PrincipalOAuth:
		return "oauth:" + principal.GrantID.String()
	case authentication.PrincipalService:
		return "service:" + principal.ServiceID
	case authentication.PrincipalSystem:
		return "system"
	default:
		return "unknown"
	}
}
