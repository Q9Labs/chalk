package recorderworker

import (
	"context"
	"fmt"
	"os"
	"path/filepath"

	"github.com/q9labs/chalk/apps/api/internal/artifactpolicy"
	"github.com/q9labs/chalk/apps/api/internal/recordingdecode"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
	"github.com/q9labs/chalk/apps/api/internal/recordingrender"
)

// NewTranscriptionAttemptFactory makes attempts for transcription jobs. They
// need no FFmpeg, compositor or encoder: each streams the microphone packets of
// the stored bundles straight into Ogg Opus speech batches, holding one bundle
// and one batch per microphone at a time.
func NewTranscriptionAttemptFactory(config ProductionRenderAttemptConfig) (*ProductionRenderAttemptFactory, error) {
	config, err := normalizeAttemptConfig(config)
	if err != nil {
		return nil, err
	}
	return &ProductionRenderAttemptFactory{config: config, kind: recordingpipeline.JobKindTranscription}, nil
}

func (attempt *ProductionRenderAttempt) runTranscription(ctx context.Context) error {
	var resolved recordingrender.ResolvedInput
	err := attempt.measure(ctx, RenderAttemptStageResolveInput, func() error {
		var resolveErr error
		resolved, resolveErr = withRenderAuthority(attempt, func(authority recordingrender.Authority) (recordingrender.ResolvedInput, error) {
			return attempt.config.Control.ResolveRenderInput(ctx, authority)
		})
		return resolveErr
	})
	if err != nil {
		return fmt.Errorf("resolve recording transcription input: %w", err)
	}
	if err := attempt.validateResolvedInput(resolved); err != nil {
		return err
	}
	if resolved.TranscriptionMode != artifactpolicy.TranscriptionAutomatic && resolved.TranscriptionMode != artifactpolicy.TranscriptionOnDemand {
		return fmt.Errorf("%w: transcription preparation requires an enabled policy", ErrInvalidProductionRenderAttempt)
	}
	downloads, err := newRenderInputDownloader(attempt, resolved)
	if err != nil {
		return err
	}
	timeline, err := attempt.transcriptionTimeline(ctx, downloads, resolved)
	if err != nil {
		return err
	}
	bundleDirectory := filepath.Join(attempt.workspace, "bundles")
	if err := os.Mkdir(bundleDirectory, 0o700); err != nil {
		return fmt.Errorf("create recording transcription bundle directory: %w", err)
	}
	bundles, objects, _, err := captureBundleFiles(resolved, bundleDirectory)
	if err != nil {
		return err
	}
	var dataKeys []recordingdecode.DataKey
	err = attempt.measure(ctx, RenderAttemptStageAccessCaptureKeys, func() error {
		var accessErr error
		dataKeys, accessErr = attempt.accessCaptureKeys(ctx, resolved.Capture)
		return accessErr
	})
	if err != nil {
		return err
	}
	defer clearDecodeDataKeys(dataKeys)
	preparation := &transcriptionPreparation{attempt: attempt, timeline: timeline, intervals: make(map[string]*microphoneInterval)}
	request := recordingdecode.Request{
		RecordingID: timeline.RecordingID, EpisodeID: timeline.EpisodeID, TenantID: resolved.TenantID.String(),
		Environment: attempt.config.Environment, OriginAuthorityID: timeline.Clock.OriginAuthorityID,
		CaptureEpoch: resolved.CaptureEpoch, DurationMS: resolved.DurationMillis, Presentation: timeline, Bundles: bundles, DataKeys: dataKeys,
	}
	load := func(ctx context.Context, file recordingdecode.BundleFile) ([]byte, error) {
		for index := range bundles {
			if bundles[index].Sequence == file.Sequence {
				return loadCaptureBundle(ctx, downloads, objects[index], file.Path)
			}
		}
		return nil, fmt.Errorf("%w: capture sequence %d has no download", ErrInvalidProductionRenderAttempt, file.Sequence)
	}
	err = attempt.measure(ctx, RenderAttemptStageSourcePreparation, func() error {
		return preparation.prepare(ctx, request, load)
	})
	clearDecodeDataKeys(dataKeys)
	if err != nil {
		return fmt.Errorf("prepare recording transcription speech: %w", err)
	}
	var source *recordingrender.TranscriptionSource
	err = attempt.measure(ctx, RenderAttemptStagePersistTranscription, func() error {
		var persistErr error
		source, persistErr = preparation.source(ctx, resolved)
		return persistErr
	})
	if err != nil {
		return err
	}
	return attempt.commitTranscription(ctx, resolved, source)
}

func (attempt *ProductionRenderAttempt) transcriptionTimeline(ctx context.Context, downloads *renderInputDownloader, resolved recordingrender.ResolvedInput) (recordingpresentation.Timeline, error) {
	presentationPath := filepath.Join(attempt.workspace, "presentation.json")
	if err := attempt.measure(ctx, RenderAttemptStageDownloadPresentation, func() error {
		return downloads.download(ctx, resolved.Presentation, presentationPath)
	}); err != nil {
		return recordingpresentation.Timeline{}, fmt.Errorf("download recording transcription presentation: %w", err)
	}
	presentationBytes, err := os.ReadFile(presentationPath)
	if err != nil {
		return recordingpresentation.Timeline{}, fmt.Errorf("read recording transcription presentation: %w", err)
	}
	if err := os.Remove(presentationPath); err != nil {
		return recordingpresentation.Timeline{}, fmt.Errorf("remove recording transcription presentation: %w", err)
	}
	timeline, err := recordingpresentation.Decode(presentationBytes)
	if err != nil {
		return recordingpresentation.Timeline{}, fmt.Errorf("decode recording transcription presentation: %w", err)
	}
	if timeline.SchemaVersion != resolved.PresentationSchemaVersion || timeline.RecordingID != resolved.RecordingID.String() || timeline.EpisodeID != resolved.EpisodeID.String() ||
		timeline.Clock.CaptureEpoch != resolved.CaptureEpoch || timeline.Clock.DurationMillis != resolved.DurationMillis || timeline.Clock.Origin != "capture_ready" || timeline.Clock.Timebase != "recording_relative_ms" {
		return recordingpresentation.Timeline{}, fmt.Errorf("%w: recording presentation does not match transcription authority", ErrInvalidProductionRenderAttempt)
	}
	return timeline, nil
}

// loadCaptureBundle downloads one verified bundle, reads it into memory and
// removes the file, so the workspace never holds more than one bundle.
func loadCaptureBundle(ctx context.Context, downloads *renderInputDownloader, object recordingrender.DownloadableObject, path string) ([]byte, error) {
	if err := downloads.download(ctx, object, path); err != nil {
		return nil, err
	}
	encoded, readErr := os.ReadFile(path)
	if removeErr := os.Remove(path); readErr == nil && removeErr != nil {
		clear(encoded)
		return nil, fmt.Errorf("remove recording capture bundle: %w", removeErr)
	}
	return encoded, readErr
}

func (attempt *ProductionRenderAttempt) commitTranscription(ctx context.Context, resolved recordingrender.ResolvedInput, source *recordingrender.TranscriptionSource) error {
	err := attempt.measure(ctx, RenderAttemptStageCommit, func() error {
		_, commitErr := withRenderAuthority(attempt, func(authority recordingrender.Authority) (*recordingrender.TranscriptionResult, error) {
			input := recordingrender.TranscriptionPreparationInput{
				Authority: authority, PresentationSHA256: append([]byte(nil), resolved.PresentationSHA256...),
				DurationMillis: resolved.DurationMillis, TranscriptionSource: source,
			}
			digest, digestErr := recordingrender.TranscriptionPreparationDigest(input)
			if digestErr != nil {
				return nil, fmt.Errorf("digest recording transcription preparation: %w", digestErr)
			}
			input.CommitDigest = digest
			result, innerCommitErr := attempt.config.Control.CommitTranscriptionPreparation(ctx, input)
			if innerCommitErr == nil {
				attempt.mu.Lock()
				attempt.committed = true
				attempt.mu.Unlock()
			}
			return result, innerCommitErr
		})
		return commitErr
	})
	if err != nil {
		return fmt.Errorf("commit recording transcription preparation: %w", err)
	}
	return nil
}
