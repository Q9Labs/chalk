package httpapi

import (
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
)

var recordingRules = errorRules{
	ruleFor(apiErrorInvalidTenantID, recordings.ErrInvalidTenantID),
	ruleFor(apiErrorInvalidRecordingID, recordings.ErrInvalidRecordingID),
	ruleFor(apiErrorRecordingNotFound, recordings.ErrRecordingNotFound),
	ruleFor(apiErrorRecordingDeleteConflict, recordings.ErrRecordingDeleteConflict),
	ruleFor(apiErrorServiceUnavailable, recordings.ErrRecordingDeleteStorage),
	ruleFor(apiErrorInvalidTenantID, recordingpipeline.ErrInvalidTenantID),
	ruleFor(apiErrorInvalidRecordingID, recordingpipeline.ErrInvalidRecordingID),
	ruleFor(apiErrorRecordingNotFound, recordingpipeline.ErrPipelineNotFound),
	ruleFor(apiErrorRecordingNotReady, recordingpipeline.ErrExportUnavailable),
	ruleFor(apiErrorRecordingExportRetryLimit, recordingpipeline.ErrExportRetryLimit),
}

var objectStorageRules = errorRules{
	ruleFor(apiErrorInvalidStorageKey, objectstorage.ErrInvalidObjectKey),
	ruleFor(apiErrorInvalidURLExpiration, objectstorage.ErrInvalidURLExpiration),
	ruleFor(apiErrorServiceUnavailable, objectstorage.ErrStoreUnavailable),
	ruleFor(apiErrorRecordingArtifactNotFound, objectstorage.ErrObjectNotFound),
}
