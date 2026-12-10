package recorderworker

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordingdecode"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
	"github.com/q9labs/chalk/apps/api/internal/recordingrender"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

const (
	nativeRenderFPS = 15
	renderVideoName = "recording.mp4"
)

var ErrInvalidProductionRenderAttempt = errors.New("invalid production recording render attempt")

// RenderAuthorityPort is the complete least-authority surface used by one
// production render attempt. Object bytes use the upload client carried by the
// implementation, never the recorder worker mTLS transport.
type RenderAuthorityPort interface {
	ResolveRenderInput(context.Context, recordingrender.Authority) (recordingrender.ResolvedInput, error)
	AccessRenderKey(context.Context, recordingrender.AccessKeyInput) (recordingrender.DataKey, error)
	DownloadRenderObject(context.Context, recordingrender.DownloadableObject, string) error
	ReserveRenderObject(context.Context, recordingrender.ReserveObjectInput) (recordingrender.ReservedObject, error)
	FinalizeRenderObject(context.Context, recordingrender.FinalizeObjectInput) (recordingrender.FinalizedObject, error)
	UploadRenderObject(context.Context, objectstorage.SignedURL, io.Reader, int64) error
	CommitRenderObject(context.Context, recordingrender.CommitObjectInput) (recordingrender.CommittedObject, error)
	CommitRender(context.Context, recordingrender.CommitInput) (recordingrender.CommitResult, error)
	CommitTranscriptionPreparation(context.Context, recordingrender.TranscriptionPreparationInput) (*recordingrender.TranscriptionResult, error)
}

type RecordingDecodeWriter func(context.Context, recordingdecode.Request) (recordingdecode.Result, error)

type ProductionRenderAttemptConfig struct {
	Control     RenderAuthorityPort
	WorkRoot    string
	Environment string
	FFmpegPath  string
	Encoder     VideoEncoder
	Compose     ComposeProducer
	Commands    CommandRunner
	Decode      RecordingDecodeWriter
	Now         func() time.Time
	RetryWait   func(context.Context, time.Duration) error
}

// ProductionRenderAttemptFactory makes attempts for one job kind: render on
// the render fleet, transcription inside the API.
type ProductionRenderAttemptFactory struct {
	config ProductionRenderAttemptConfig
	kind   recordingpipeline.JobKind
}

func NewProductionRenderAttemptFactory(config ProductionRenderAttemptConfig) (*ProductionRenderAttemptFactory, error) {
	config, err := normalizeAttemptConfig(config)
	if err != nil {
		return nil, err
	}
	config.FFmpegPath = strings.TrimSpace(config.FFmpegPath)
	if config.Decode == nil {
		config.Decode = recordingdecode.Write
	}
	if config.Compose == nil || config.Commands == nil {
		return nil, ErrInvalidProductionRenderAttempt
	}
	if config.Encoder != EncoderLibX264 && config.Encoder != EncoderVideoToolbox && config.Encoder != EncoderNVENC {
		return nil, ErrInvalidProductionRenderAttempt
	}
	return &ProductionRenderAttemptFactory{config: config, kind: recordingpipeline.JobKindRender}, nil
}

func normalizeAttemptConfig(config ProductionRenderAttemptConfig) (ProductionRenderAttemptConfig, error) {
	config.WorkRoot = filepath.Clean(config.WorkRoot)
	config.Environment = strings.TrimSpace(config.Environment)
	if config.RetryWait == nil {
		config.RetryWait = waitForCaptureDaemon
	}
	if config.Now == nil {
		config.Now = func() time.Time { return time.Now().UTC() }
	}
	if config.Control == nil || !filepath.IsAbs(config.WorkRoot) || config.Environment == "" {
		return config, ErrInvalidProductionRenderAttempt
	}
	if info, err := os.Stat(config.WorkRoot); err != nil || !info.IsDir() {
		return config, ErrInvalidProductionRenderAttempt
	}
	return config, nil
}

func (factory *ProductionRenderAttemptFactory) NewRenderAttempt(_ context.Context, claim ClaimResult) (RenderAttempt, error) {
	if factory == nil {
		return nil, ErrInvalidProductionRenderAttempt
	}
	authority, err := renderAuthorityFromClaim(claim, factory.config.Now())
	if err != nil {
		return nil, err
	}
	if claim.Envelope.Kind != factory.kind {
		return nil, fmt.Errorf("%w: %s worker cannot run a %s job", ErrInvalidProductionRenderAttempt, factory.kind, claim.Envelope.Kind)
	}
	workspace, err := os.MkdirTemp(factory.config.WorkRoot, "recording-render-"+authority.RecordingID.String()+"-")
	if err != nil {
		return nil, fmt.Errorf("create recording render workspace: %w", err)
	}
	if err := os.Chmod(workspace, 0o700); err != nil {
		_ = os.RemoveAll(workspace)
		return nil, fmt.Errorf("secure recording render workspace: %w", err)
	}
	return &ProductionRenderAttempt{config: factory.config, claim: claim, authority: authority, workspace: workspace}, nil
}

type ProductionRenderAttempt struct {
	config    ProductionRenderAttemptConfig
	claim     ClaimResult
	workspace string
	leaseGate sync.Mutex

	mu        sync.Mutex
	authority recordingrender.Authority
	run       bool
	committed bool
	closed    bool
}

func (attempt *ProductionRenderAttempt) RenewLease(renew RenderLeaseRenewal) (recordingpipeline.LeaseInput, error) {
	if attempt == nil || renew == nil {
		return recordingpipeline.LeaseInput{}, ErrInvalidProductionRenderAttempt
	}
	attempt.leaseGate.Lock()
	defer attempt.leaseGate.Unlock()
	attempt.mu.Lock()
	committed := attempt.committed
	closed := attempt.closed
	attempt.mu.Unlock()
	if committed {
		return recordingpipeline.LeaseInput{}, ErrRenderAttemptCommitted
	}
	if closed {
		return recordingpipeline.LeaseInput{}, ErrInvalidProductionRenderAttempt
	}
	lease, expiresAt, err := renew()
	if err != nil {
		return recordingpipeline.LeaseInput{}, err
	}
	if recordingpipeline.ValidateLeaseInput(lease) != nil || !expiresAt.After(attempt.config.Now().UTC()) {
		return recordingpipeline.LeaseInput{}, ErrInvalidProductionRenderAttempt
	}
	attempt.mu.Lock()
	defer attempt.mu.Unlock()
	if attempt.closed || lease.JobID != attempt.authority.JobID || lease.AttemptCount != attempt.authority.AttemptCount || lease.FencingGeneration != attempt.authority.FencingGeneration || lease.CaptureEpoch != attempt.authority.CaptureEpoch || lease.LeaseToken != attempt.authority.LeaseToken || lease.LeaseOwner != attempt.authority.LeaseOwner || !bytes.Equal(lease.EnvelopeDigest, attempt.authority.EnvelopeDigest) {
		return recordingpipeline.LeaseInput{}, ErrInvalidProductionRenderAttempt
	}
	attempt.authority.LeaseExpiresAt = expiresAt.UTC()
	return lease, nil
}

func (attempt *ProductionRenderAttempt) Close() error {
	if attempt == nil {
		return nil
	}
	attempt.mu.Lock()
	if attempt.closed {
		attempt.mu.Unlock()
		return nil
	}
	attempt.closed = true
	workspace := attempt.workspace
	attempt.mu.Unlock()
	return os.RemoveAll(workspace)
}

func (attempt *ProductionRenderAttempt) Run(ctx context.Context) error {
	if attempt == nil {
		return ErrInvalidProductionRenderAttempt
	}
	attempt.mu.Lock()
	if attempt.run || attempt.closed {
		attempt.mu.Unlock()
		return ErrInvalidProductionRenderAttempt
	}
	attempt.run = true
	attempt.mu.Unlock()

	deadline, err := time.Parse(time.RFC3339Nano, attempt.claim.Envelope.HardDeadline)
	if err != nil {
		return ErrInvalidProductionRenderAttempt
	}
	ctx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	if attempt.claim.Envelope.Kind == recordingpipeline.JobKindTranscription {
		return attempt.runTranscription(ctx)
	}
	if attempt.claim.Envelope.Kind != recordingpipeline.JobKindRender {
		return ErrInvalidProductionRenderAttempt
	}

	var resolved recordingrender.ResolvedInput
	err = attempt.measure(ctx, RenderAttemptStageResolveInput, func() error {
		var resolveErr error
		resolved, resolveErr = withRenderAuthority(attempt, func(authority recordingrender.Authority) (recordingrender.ResolvedInput, error) {
			return attempt.config.Control.ResolveRenderInput(ctx, authority)
		})
		return resolveErr
	})
	if err != nil {
		return fmt.Errorf("resolve recording render input: %w", err)
	}
	if err := attempt.validateResolvedInput(resolved); err != nil {
		return err
	}

	downloads, err := newRenderInputDownloader(attempt, resolved)
	if err != nil {
		return err
	}

	presentationPath := filepath.Join(attempt.workspace, "presentation.json")
	assetManifestPath := filepath.Join(attempt.workspace, "asset-manifest.json")
	bundleDirectory := filepath.Join(attempt.workspace, "bundles")
	assetDirectory := filepath.Join(attempt.workspace, "assets")
	if err := os.Mkdir(bundleDirectory, 0o700); err != nil {
		return fmt.Errorf("create recording bundle directory: %w", err)
	}
	if err := os.Mkdir(assetDirectory, 0o700); err != nil {
		return fmt.Errorf("create recording asset directory: %w", err)
	}
	if err := attempt.measure(ctx, RenderAttemptStageDownloadPresentation, func() error {
		return downloads.download(ctx, resolved.Presentation, presentationPath)
	}); err != nil {
		return fmt.Errorf("download recording presentation: %w", err)
	}
	if err := attempt.measure(ctx, RenderAttemptStageDownloadAssetManifest, func() error {
		return downloads.download(ctx, resolved.AssetManifest, assetManifestPath)
	}); err != nil {
		return fmt.Errorf("download recording asset manifest: %w", err)
	}
	presentationBytes, err := os.ReadFile(presentationPath)
	if err != nil {
		return fmt.Errorf("read recording presentation: %w", err)
	}
	timeline, err := recordingpresentation.Decode(presentationBytes)
	if err != nil {
		return fmt.Errorf("decode recording presentation: %w", err)
	}
	if err := attempt.validateTimeline(resolved, timeline); err != nil {
		return err
	}
	if err := attempt.measure(ctx, RenderAttemptStageStageAssets, func() error {
		return attempt.stageAssets(ctx, downloads, resolved, timeline, assetManifestPath, assetDirectory)
	}); err != nil {
		return err
	}
	var bundles []recordingdecode.BundleFile
	var inputBytes int64
	err = attempt.measure(ctx, RenderAttemptStageDownloadCapture, func() error {
		var downloadErr error
		bundles, inputBytes, downloadErr = attempt.downloadCapture(ctx, downloads, resolved, bundleDirectory)
		return downloadErr
	})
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
	decodedDirectory := filepath.Join(attempt.workspace, "decoded")
	var decoded recordingdecode.Result
	err = attempt.measure(ctx, RenderAttemptStageSourcePreparation, func() error {
		var decodeErr error
		decoded, decodeErr = attempt.config.Decode(ctx, recordingdecode.Request{
			RecordingID: timeline.RecordingID, EpisodeID: timeline.EpisodeID, TenantID: resolved.TenantID.String(),
			Environment: attempt.config.Environment, OriginAuthorityID: timeline.Clock.OriginAuthorityID,
			CaptureEpoch: resolved.CaptureEpoch, DurationMS: resolved.DurationMillis, OutputDirectory: decodedDirectory,
			FFmpegPath: attempt.config.FFmpegPath, Presentation: timeline, Bundles: bundles, DataKeys: dataKeys,
			VideoPassthrough: attempt.config.Compose != nil,
		})
		return decodeErr
	})
	clearDecodeDataKeys(dataKeys)
	if err != nil {
		return fmt.Errorf("decode authenticated recording media: %w", err)
	}

	frameRequest, err := videoFrameRequest(resolved, timeline, decoded, attempt.workspace, presentationPath, assetDirectory)
	if err != nil {
		return err
	}
	videoPath := filepath.Join(attempt.workspace, renderVideoName)
	expected, err := attempt.renderVideo(ctx, frameRequest, videoPath)
	if err != nil {
		return err
	}
	var mediaFacts MediaFacts
	err = attempt.measure(ctx, RenderAttemptStageProbe, func() error {
		var probeErr error
		mediaFacts, probeErr = VerifyRecordingMedia(ctx, attempt.config.Commands, videoPath, expected)
		return probeErr
	})
	if err != nil {
		return fmt.Errorf("verify encoded recording: %w", err)
	}
	factsBytes, err := json.Marshal(mediaFacts)
	if err != nil {
		return fmt.Errorf("encode recording media facts: %w", err)
	}
	factsDigest := sha256.Sum256(factsBytes)
	videoDuration := resolved.DurationMillis
	var video recordingrender.CommitObjectReference
	err = attempt.measure(ctx, RenderAttemptStagePersistVideo, func() error {
		var persistErr error
		video, persistErr = attempt.persistFile(ctx, recordingrender.PurposeRecordingVideo, "video", videoPath, &videoDuration)
		return persistErr
	})
	if err != nil {
		return err
	}

	commit := recordingrender.CommitInput{
		PresentationSHA256: append([]byte(nil), resolved.PresentationSHA256...),
		VideoDegradation:   decoded.VideoDegradation,
		DurationMillis:     resolved.DurationMillis, Video: video, FFprobeFactsDigest: append([]byte(nil), factsDigest[:]...),
	}
	if err := attempt.measure(ctx, RenderAttemptStageCommit, func() error {
		_, commitErr := withRenderAuthority(attempt, func(authority recordingrender.Authority) (recordingrender.CommitResult, error) {
			// Keep heartbeats out until an ambiguous final commit is confirmed.
			return retryRenderCall(ctx, attempt, "commit_render", func(ctx context.Context) (recordingrender.CommitResult, error) {
				commit.Authority = authority
				digest, digestErr := recordingrender.CommitDigest(commit)
				if digestErr != nil {
					return recordingrender.CommitResult{}, fmt.Errorf("digest recording render commit: %w", digestErr)
				}
				commit.CommitDigest = digest
				result, innerCommitErr := attempt.config.Control.CommitRender(ctx, commit)
				if innerCommitErr == nil {
					attempt.mu.Lock()
					attempt.committed = true
					attempt.mu.Unlock()
				}
				return result, innerCommitErr
			})
		})
		return commitErr
	}); err != nil {
		return fmt.Errorf("commit recording Artifact: %w", err)
	}
	_ = inputBytes
	return nil
}

func (attempt *ProductionRenderAttempt) renderVideo(ctx context.Context, request FrameRenderRequest, videoPath string) (RecordingMediaExpectation, error) {
	request.FPS = nativeRenderFPS
	expected, err := BuildRecordingMediaExpectation(request.Width, request.Height, request.FPS, request.DurationMs)
	if err != nil {
		return RecordingMediaExpectation{}, fmt.Errorf("build recording media expectation: %w", err)
	}
	if err := attempt.measure(ctx, RenderAttemptStageCompositionEncoding, func() error {
		_, composeErr := attempt.config.Compose.Compose(ctx, request, videoPath)
		return composeErr
	}); err != nil {
		return RecordingMediaExpectation{}, fmt.Errorf("compose recording video: %w", err)
	}
	return expected, nil
}

func (attempt *ProductionRenderAttempt) currentAuthority() recordingrender.Authority {
	attempt.mu.Lock()
	defer attempt.mu.Unlock()
	authority := attempt.authority
	authority.EnvelopeDigest = append([]byte(nil), authority.EnvelopeDigest...)
	return authority
}

// Ten requests with the claim retry wait absorb a brief outage without starting
// the render again. Only retries use the capture completion budget: a healthy
// first upload retains its existing attempt deadline and upload grant lifetime.
const renderControlPlaneAttempts = 10

func retryRenderCall[T any](ctx context.Context, attempt *ProductionRenderAttempt, operation string, call func(context.Context) (T, error)) (result T, err error) {
	if attempt.claim.Envelope.Kind != recordingpipeline.JobKindRender {
		return call(ctx)
	}
	var zero T
	if err := ctx.Err(); err != nil {
		return zero, err
	}
	result, err = call(ctx)
	retryable := func(err error) bool {
		return errors.Is(err, ErrControlPlaneRetryable) && !errors.Is(err, ErrControlPlaneFenced) && !errors.Is(err, ErrControlPlaneTerminal)
	}
	if !retryable(err) {
		return result, err
	}
	requests := 1
	defer func() {
		outcome := "gave_up"
		if err == nil {
			outcome = "succeeded"
		}
		slog.InfoContext(ctx, "recorder render finishing retry", "operation", operation, "requests", requests, "outcome", outcome)
	}()
	ctx, cancel := context.WithTimeout(ctx, DefaultCompletionRetry)
	defer cancel()
	wait := attempt.config.RetryWait
	if wait == nil {
		wait = waitForCaptureDaemon
	}
	for tries := 1; tries < renderControlPlaneAttempts; tries++ {
		if waitErr := wait(ctx, DefaultClaimRetryWait); waitErr != nil {
			return zero, errors.Join(err, waitErr)
		}
		if contextErr := ctx.Err(); contextErr != nil {
			return zero, errors.Join(err, contextErr)
		}
		requests++
		result, err = call(ctx)
		if !retryable(err) {
			return result, err
		}
	}
	return result, err
}

func retryRenderAuthority[T any](ctx context.Context, attempt *ProductionRenderAttempt, operation string, call func(context.Context, recordingrender.Authority) (T, error)) (T, error) {
	return retryRenderCall(ctx, attempt, operation, func(ctx context.Context) (T, error) {
		// Release the gate after each request, before waiting, so heartbeats can renew.
		return withRenderAuthority(attempt, func(authority recordingrender.Authority) (T, error) { return call(ctx, authority) })
	})
}

func withRenderAuthority[T any](attempt *ProductionRenderAttempt, call func(recordingrender.Authority) (T, error)) (T, error) {
	attempt.leaseGate.Lock()
	defer attempt.leaseGate.Unlock()
	return call(attempt.currentAuthority())
}

func (attempt *ProductionRenderAttempt) validateResolvedInput(input recordingrender.ResolvedInput) error {
	if input.TranscriptionMode.Validate() != nil {
		return fmt.Errorf("%w: missing or invalid transcription policy", ErrInvalidProductionRenderAttempt)
	}
	envelope := attempt.claim.Envelope
	presentationSHA, err := hex.DecodeString(envelope.PresentationSHA256)
	readyAt, readyErr := time.Parse(time.RFC3339Nano, *envelope.CaptureReadyAt)
	if err != nil || readyErr != nil || input.SchemaVersion != recordingrender.InputSchemaVersion ||
		input.TenantID.String() != envelope.TenantID || input.SpaceID.String() != envelope.SpaceID || input.EpisodeID.String() != envelope.EpisodeID || input.RecordingID.String() != envelope.RecordingID ||
		input.CaptureEpoch != envelope.CaptureEpoch || input.PresentationHandle.String() != envelope.PresentationHandle || input.PresentationSchemaVersion != envelope.PresentationSchemaVersion ||
		input.PresentationProfileVersion != envelope.PresentationProfileVersion || !bytes.Equal(input.PresentationSHA256, presentationSHA) ||
		input.DurationMillis != envelope.PresentationDurationMillis || !input.CaptureReadyAt.Equal(readyAt) || len(input.Capture) == 0 {
		return fmt.Errorf("%w: resolved recording render input does not match its claim", ErrInvalidProductionRenderAttempt)
	}
	return nil
}

func (attempt *ProductionRenderAttempt) validateTimeline(input recordingrender.ResolvedInput, timeline recordingpresentation.Timeline) error {
	viewport := timeline.Initial.Profile.Viewport
	validViewport := (viewport.Width == 1280 && viewport.Height == 720) || (viewport.Width == 1920 && viewport.Height == 1080)
	if timeline.SchemaVersion != input.PresentationSchemaVersion || timeline.RecordingID != input.RecordingID.String() || timeline.EpisodeID != input.EpisodeID.String() ||
		timeline.Clock.CaptureEpoch != input.CaptureEpoch || timeline.Clock.DurationMillis != input.DurationMillis || timeline.Clock.Origin != "capture_ready" || timeline.Clock.Timebase != "recording_relative_ms" ||
		timeline.Initial.Profile.Version != input.PresentationProfileVersion || !validViewport || viewport.DeviceScaleFactor != 1 {
		return fmt.Errorf("%w: recording presentation does not match render authority or profile", ErrInvalidProductionRenderAttempt)
	}
	return nil
}

func (attempt *ProductionRenderAttempt) stageAssets(ctx context.Context, downloads *renderInputDownloader, input recordingrender.ResolvedInput, timeline recordingpresentation.Timeline, manifestPath, assetDirectory string) error {
	encoded, err := os.ReadFile(manifestPath)
	if err != nil {
		return fmt.Errorf("read recording asset manifest: %w", err)
	}
	var manifest recordingpresentation.AssetManifest
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&manifest); err != nil {
		return fmt.Errorf("decode recording asset manifest: %w", err)
	}
	var trailing json.RawMessage
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		return fmt.Errorf("%w: recording asset manifest has trailing data", ErrInvalidProductionRenderAttempt)
	}
	if manifest.SchemaVersion != recordingpresentation.AssetManifestSchemaVersion || manifest.PresentationHandle != input.PresentationHandle.String() || len(manifest.Assets) != len(timeline.Assets) || len(input.Assets) != len(timeline.Assets) {
		return fmt.Errorf("%w: recording asset manifest authority mismatch", ErrInvalidProductionRenderAttempt)
	}
	for index, timelineAsset := range timeline.Assets {
		entry, object := manifest.Assets[index], input.Assets[index]
		if entry.Ordinal != index || entry.ID != timelineAsset.ID || entry.Kind != timelineAsset.Kind || entry.ObjectKey != timelineAsset.ObjectKey || entry.ObjectVersion != object.ObjectVersion || entry.ObjectETag != object.ObjectETag || entry.ContentType != timelineAsset.ContentType || entry.ByteSize != timelineAsset.ByteSize || entry.SHA256 != timelineAsset.SHA256 ||
			entry.ObjectKey != object.ObjectKey || entry.ContentType != object.ContentType || entry.ByteSize != object.ByteSize || entry.SHA256 != hex.EncodeToString(object.SHA256) {
			return fmt.Errorf("%w: recording asset manifest entry %d mismatch", ErrInvalidProductionRenderAttempt, index)
		}
		assetPath := filepath.Join(assetDirectory, timelineAsset.SHA256)
		if err := downloads.download(ctx, object, assetPath); err != nil {
			return fmt.Errorf("download recording asset %d: %w", index, err)
		}
	}
	return nil
}

func (attempt *ProductionRenderAttempt) downloadCapture(ctx context.Context, downloads *renderInputDownloader, input recordingrender.ResolvedInput, directory string) ([]recordingdecode.BundleFile, int64, error) {
	bundles, objects, total, err := captureBundleFiles(input, directory)
	if err != nil {
		return nil, 0, err
	}
	for index, bundle := range bundles {
		if err := downloads.download(ctx, objects[index], bundle.Path); err != nil {
			return nil, 0, fmt.Errorf("download recording capture sequence %d: %w", bundle.Sequence, err)
		}
	}
	return bundles, total, nil
}

// captureBundleFiles orders the committed capture objects and names the local
// file each one is downloaded to, without downloading any of them.
func captureBundleFiles(input recordingrender.ResolvedInput, directory string) ([]recordingdecode.BundleFile, []recordingrender.DownloadableObject, int64, error) {
	capture := append([]recordingrender.DownloadableCaptureObject(nil), input.Capture...)
	sort.Slice(capture, func(i, j int) bool { return capture[i].SequenceNumber < capture[j].SequenceNumber })
	bundles := make([]recordingdecode.BundleFile, 0, len(capture))
	objects := make([]recordingrender.DownloadableObject, 0, len(capture))
	var total int64
	for index, object := range capture {
		// Reservations allocate zero-based numbers before upload; uncommitted
		// reservations can leave holes in the authoritative committed sequence.
		if object.SequenceNumber < 0 || (index > 0 && object.SequenceNumber <= capture[index-1].SequenceNumber) || object.ByteSize < 0 || total > recordingdecode.MaximumInputBytes-object.ByteSize {
			return nil, nil, 0, fmt.Errorf("%w: recording capture sequence or byte bound", ErrInvalidProductionRenderAttempt)
		}
		total += object.ByteSize
		objects = append(objects, recordingrender.DownloadableObject{ObjectFacts: object.ObjectFacts, Download: object.Download})
		bundles = append(bundles, recordingdecode.BundleFile{
			Path: filepath.Join(directory, fmt.Sprintf("%08d.bundle", object.SequenceNumber)), ExpectedSHA256: hex.EncodeToString(object.SHA256), Sequence: uint64(object.SequenceNumber),
			CaptureEpoch: object.CaptureEpoch, CaptureJobID: object.CaptureJobID.String(), RecorderEnvelopeDigest: hex.EncodeToString(object.EnvelopeDigest),
			BundleSchema: object.BundleSchema, KeyHandle: object.KeyHandle.String(),
		})
	}
	return bundles, objects, total, nil
}

func (attempt *ProductionRenderAttempt) accessCaptureKeys(ctx context.Context, capture []recordingrender.DownloadableCaptureObject) ([]recordingdecode.DataKey, error) {
	type captureKeyAuthority struct {
		keyHandle      utilities.ID
		captureJobID   utilities.ID
		envelopeDigest string
	}
	epochAuthorities := make(map[int64]captureKeyAuthority)
	for _, object := range capture {
		authority := captureKeyAuthority{keyHandle: object.KeyHandle, captureJobID: object.CaptureJobID, envelopeDigest: string(object.EnvelopeDigest)}
		if object.CaptureEpoch <= 0 || authority.keyHandle.IsZero() || authority.captureJobID.IsZero() || len(object.EnvelopeDigest) != sha256.Size {
			return nil, fmt.Errorf("%w: recording capture key authority", ErrInvalidProductionRenderAttempt)
		}
		if existing, ok := epochAuthorities[object.CaptureEpoch]; ok && existing != authority {
			return nil, fmt.Errorf("%w: recording capture epoch authority changed", ErrInvalidProductionRenderAttempt)
		}
		epochAuthorities[object.CaptureEpoch] = authority
	}
	epochs := make([]int64, 0, len(epochAuthorities))
	for epoch := range epochAuthorities {
		epochs = append(epochs, epoch)
	}
	sort.Slice(epochs, func(i, j int) bool { return epochs[i] < epochs[j] })
	keys := make([]recordingdecode.DataKey, 0, len(epochs))
	for _, epoch := range epochs {
		key, err := withRenderAuthority(attempt, func(authority recordingrender.Authority) (recordingrender.DataKey, error) {
			return attempt.config.Control.AccessRenderKey(ctx, recordingrender.AccessKeyInput{Authority: authority, CaptureEpoch: epoch})
		})
		if err != nil {
			clearDecodeDataKeys(keys)
			return nil, fmt.Errorf("access recording capture epoch %d key: %w", epoch, err)
		}
		if key.CaptureEpoch != epoch || key.KeyHandle != epochAuthorities[epoch].keyHandle || len(key.Plaintext) != 32 {
			clear(key.Plaintext)
			clearDecodeDataKeys(keys)
			return nil, fmt.Errorf("%w: recording capture epoch %d key mismatch", ErrInvalidProductionRenderAttempt, epoch)
		}
		keys = append(keys, recordingdecode.DataKey{CaptureEpoch: epoch, Plaintext: key.Plaintext})
	}
	return keys, nil
}

func clearDecodeDataKeys(keys []recordingdecode.DataKey) {
	for index := range keys {
		clear(keys[index].Plaintext)
		keys[index].Plaintext = nil
	}
}

func (attempt *ProductionRenderAttempt) persistFile(ctx context.Context, purpose recordingrender.ObjectPurpose, stableName, path string, duration *int64) (recordingrender.CommitObjectReference, error) {
	info, err := os.Stat(path)
	if err != nil {
		return recordingrender.CommitObjectReference{}, fmt.Errorf("inspect recording render object %s: %w", purpose, err)
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 {
		return recordingrender.CommitObjectReference{}, fmt.Errorf("%w: recording render object %s is not a non-empty regular file", ErrInvalidProductionRenderAttempt, purpose)
	}
	file, err := os.Open(path)
	if err != nil {
		return recordingrender.CommitObjectReference{}, fmt.Errorf("open recording render object %s: %w", purpose, err)
	}
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		_ = file.Close()
		return recordingrender.CommitObjectReference{}, fmt.Errorf("hash recording render object %s: %w", purpose, err)
	}
	if err := file.Close(); err != nil {
		return recordingrender.CommitObjectReference{}, err
	}
	checksum := hash.Sum(nil)
	authority := attempt.currentAuthority()
	reserved, err := retryRenderAuthority(ctx, attempt, "reserve_object", func(ctx context.Context, current recordingrender.Authority) (recordingrender.ReservedObject, error) {
		return attempt.config.Control.ReserveRenderObject(ctx, recordingrender.ReserveObjectInput{
			Authority: current, Purpose: purpose, ReservationRequestID: deterministicRenderID(authority, "reserve:"+string(purpose)+":"+stableName),
		})
	})
	if err != nil {
		return recordingrender.CommitObjectReference{}, fmt.Errorf("reserve recording render object %s: %w", purpose, err)
	}
	contentType := map[recordingrender.ObjectPurpose]string{
		recordingrender.PurposeRecordingVideo: "video/mp4", recordingrender.PurposeTranscriptionAudio: "audio/ogg", recordingrender.PurposeTranscriptionManifest: "application/json",
	}[purpose]
	finalized, err := retryRenderAuthority(ctx, attempt, "finalize_object", func(ctx context.Context, authority recordingrender.Authority) (recordingrender.FinalizedObject, error) {
		return attempt.config.Control.FinalizeRenderObject(ctx, recordingrender.FinalizeObjectInput{
			Authority: authority, AllocationID: reserved.AllocationID, Purpose: purpose, ContentType: contentType,
			ByteSize: info.Size(), SHA256: checksum, DurationMillis: duration,
		})
	})
	if err != nil {
		return recordingrender.CommitObjectReference{}, fmt.Errorf("finalize recording render object %s: %w", purpose, err)
	}
	if finalized.AllocationID != reserved.AllocationID || finalized.ObjectKey != reserved.ObjectKey || finalized.Purpose != purpose || finalized.AllocationVersion != reserved.AllocationVersion {
		return recordingrender.CommitObjectReference{}, fmt.Errorf("%w: finalized recording render object changed its reservation", ErrInvalidProductionRenderAttempt)
	}
	// Conditional PUT cannot overwrite an uploaded object. If a response was lost,
	// a repeated PUT may return 412; the commit below verifies all stored facts.
	retriedUpload := false
	_, err = retryRenderCall(ctx, attempt, "upload_object", func(ctx context.Context) (struct{}, error) {
		file, openErr := os.Open(path)
		if openErr != nil {
			return struct{}{}, openErr
		}
		uploadErr := attempt.config.Control.UploadRenderObject(ctx, finalized.Upload, file, info.Size())
		closeErr := file.Close()
		var httpErr HTTPError
		if retriedUpload && errors.As(uploadErr, &httpErr) && httpErr.Status == http.StatusPreconditionFailed {
			uploadErr = nil
		}
		if errors.Is(uploadErr, ErrControlPlaneRetryable) {
			retriedUpload = true
		}
		return struct{}{}, errors.Join(uploadErr, closeErr)
	})
	if err != nil {
		return recordingrender.CommitObjectReference{}, fmt.Errorf("upload recording render object %s: %w", purpose, err)
	}
	committed, err := retryRenderAuthority(ctx, attempt, "commit_object", func(ctx context.Context, authority recordingrender.Authority) (recordingrender.CommittedObject, error) {
		return attempt.config.Control.CommitRenderObject(ctx, recordingrender.CommitObjectInput{Authority: authority, AllocationID: reserved.AllocationID, UploadToken: finalized.UploadToken})
	})
	if err != nil {
		return recordingrender.CommitObjectReference{}, fmt.Errorf("commit recording render object %s: %w", purpose, err)
	}
	if committed.AllocationID != reserved.AllocationID || committed.Object.ObjectKey != reserved.ObjectKey || committed.Purpose != purpose || committed.AllocationVersion != reserved.AllocationVersion || committed.Object.ContentType != contentType || committed.Object.ByteSize != info.Size() || !bytes.Equal(committed.Object.SHA256, checksum) || !equalRenderDuration(committed.DurationMillis, duration) {
		return recordingrender.CommitObjectReference{}, fmt.Errorf("%w: committed recording render object facts changed", ErrInvalidProductionRenderAttempt)
	}
	return recordingrender.CommitObjectReference{AllocationID: committed.AllocationID, Purpose: purpose, Object: committed.Object, DurationMillis: committed.DurationMillis}, nil
}

func renderAuthorityFromClaim(claim ClaimResult, now time.Time) (recordingrender.Authority, error) {
	envelope := claim.Envelope
	tenantID, e1 := utilities.ParseID(envelope.TenantID)
	spaceID, e2 := utilities.ParseID(envelope.SpaceID)
	episodeID, e3 := utilities.ParseID(envelope.EpisodeID)
	recordingID, e4 := utilities.ParseID(envelope.RecordingID)
	jobID, e5 := utilities.ParseID(envelope.JobID)
	renderInputHandle, e6 := utilities.ParseID(envelope.RenderInputHandle)
	keyHandle, e7 := utilities.ParseID(envelope.KeyHandle)
	objectHandle, e8 := utilities.ParseID(envelope.ObjectHandle)
	_, e9 := utilities.ParseID(envelope.PresentationHandle)
	presentationSHA, e10 := hex.DecodeString(envelope.PresentationSHA256)
	var e11 error
	if envelope.CaptureReadyAt == nil {
		e11 = errors.New("capture ready time is absent")
	} else {
		_, e11 = time.Parse(time.RFC3339Nano, *envelope.CaptureReadyAt)
	}
	deadline, e12 := time.Parse(time.RFC3339Nano, envelope.HardDeadline)
	if !deadline.After(now.UTC()) || errors.Join(e1, e2, e3, e4, e5, e6, e7, e8, e9, e10, e11, e12) != nil || len(presentationSHA) != sha256.Size || envelope.PresentationSHA256 != strings.ToLower(envelope.PresentationSHA256) || !isRenderWorkerJobKind(envelope.Kind) || claim.ClaimRequestID.IsZero() || len(claim.EnvelopeDigest) != sha256.Size || strings.TrimSpace(claim.LeaseToken) == "" || strings.TrimSpace(claim.LeaseOwner) == "" || !claim.LeaseExpiresAt.After(now.UTC()) {
		return recordingrender.Authority{}, ErrInvalidProductionRenderAttempt
	}
	authority := recordingrender.Authority{
		TenantID: tenantID, SpaceID: spaceID, EpisodeID: episodeID, RecordingID: recordingID, JobID: jobID,
		RenderInputHandle: renderInputHandle, KeyHandle: keyHandle, ObjectHandle: objectHandle,
		AttemptCount: envelope.AttemptCount, FencingGeneration: envelope.FencingGeneration, CaptureEpoch: envelope.CaptureEpoch,
		EnvelopeDigest: append([]byte(nil), claim.EnvelopeDigest...), LeaseToken: claim.LeaseToken, LeaseOwner: claim.LeaseOwner, LeaseExpiresAt: claim.LeaseExpiresAt,
	}
	if err := authority.Validate(); err != nil || envelope.PresentationHandle == "" || envelope.PresentationSHA256 == "" || envelope.CaptureReadyAt == nil {
		return recordingrender.Authority{}, ErrInvalidProductionRenderAttempt
	}
	return authority, nil
}

func isRenderWorkerJobKind(kind recordingpipeline.JobKind) bool {
	return kind == recordingpipeline.JobKindRender || kind == recordingpipeline.JobKindTranscription
}

func equalRenderDuration(left, right *int64) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return *left == *right
}

func deterministicRenderID(authority recordingrender.Authority, name string) utilities.ID {
	hash := sha256.New()
	_, _ = hash.Write([]byte("chalk.recording.render.id.v1\x00"))
	_, _ = hash.Write([]byte(authority.RecordingID.String()))
	_, _ = hash.Write([]byte{'\x00'})
	_, _ = hash.Write([]byte(authority.JobID.String()))
	_, _ = hash.Write([]byte{'\x00'})
	_, _ = hash.Write([]byte(strconv.FormatInt(authority.FencingGeneration, 10)))
	_, _ = hash.Write([]byte{'\x00'})
	_, _ = hash.Write([]byte(name))
	sum := hash.Sum(nil)
	var value [16]byte
	copy(value[:], sum)
	value[6] = (value[6] & 0x0f) | 0x40
	value[8] = (value[8] & 0x3f) | 0x80
	clear(sum)
	return utilities.IDFromBytes(value)
}
