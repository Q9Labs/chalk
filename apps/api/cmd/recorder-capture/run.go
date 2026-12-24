package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mtls"
	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/recorderworker"
	"github.com/q9labs/chalk/apps/api/internal/recordingkeys"
	"github.com/q9labs/chalk/apps/api/internal/recordingobjects"
)

func runWorker(environment, controlPlaneURL, workerCertificate, workerKey, serverCA, serverName, keyFrameInterval, captureSlots, claimPoll, captureTapPath string) error {
	if strings.TrimSpace(environment) == "" {
		return errors.New("--environment or CHALK_RECORDER_ENVIRONMENT is required")
	}
	if strings.TrimSpace(controlPlaneURL) == "" {
		return errors.New("--control-plane-url or CHALK_RECORDER_CONTROL_PLANE_URL is required")
	}
	noWorkWait, err := parseClaimPoll(claimPoll)
	if err != nil {
		return err
	}
	slots, err := parseCaptureSlots(captureSlots)
	if err != nil {
		return err
	}
	interval, err := parseKeyFrameInterval(keyFrameInterval)
	if err != nil {
		return err
	}
	tapPath, err := parseCaptureTapPath(captureTapPath)
	if err != nil {
		return err
	}
	controlTransport, err := mtls.NewReloadingClientTransport(workerCertificate, workerKey, serverCA, serverName)
	if err != nil {
		return fmt.Errorf("load recorder worker mTLS config: %w", err)
	}
	controlHTTP := &http.Client{Transport: controlTransport, Timeout: 30 * time.Second}
	controlBase, err := parseCommandBaseURL(controlPlaneURL)
	if err != nil {
		return err
	}
	ports, err := newHTTPRecorderPorts(controlBase, controlHTTP)
	if err != nil {
		return fmt.Errorf("create recorder control-plane client: %w", err)
	}
	control := ports.authority
	factory, err := recorderworker.NewPionCaptureAttemptFactory(recorderworker.PionCaptureAttemptFactoryConfig{
		Signaling:      control,
		Plans:          control,
		Keys:           ports,
		Objects:        ports,
		Bundles:        ports,
		Lifecycle:      ports,
		CaptureTapPath: tapPath,
		Attempt:        recorderworker.CaptureAttemptConfig{Environment: environment, KeyFrameInterval: interval},
	})
	if err != nil {
		return fmt.Errorf("create recorder capture factory: %w", err)
	}
	daemon, err := recorderworker.NewCaptureDaemon(control, factory, recorderworker.CaptureDaemonConfig{Slots: slots, NoWorkWait: noWorkWait})
	if err != nil {
		return fmt.Errorf("create recorder capture daemon: %w", err)
	}
	reporter, err := recorderworker.NewReadinessReporter(control)
	if err != nil {
		return fmt.Errorf("create recorder capture readiness reporter: %w", err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := reporter.AwaitControlPlane(ctx); err != nil {
		return err
	}
	telemetry, err := observability.StartRecorderWorker(ctx, "chalk-recorder-capture", os.Getenv, os.Stderr, control.TelemetryExport)
	if err != nil {
		return err
	}
	defer telemetry.Close("recorder-capture", os.Stderr)
	stopResources := recorderworker.StartProcessResourceLogs(ctx, "capture")
	defer stopResources()
	return runProcess(ctx, control, workerCertificate, reporter, daemon)
}

// runProcess records as the only process of its worker, until it is stopped or another process takes the worker over.
func runProcess(ctx context.Context, control *recorderworker.ControlPlaneClient, certificateFile string, reporter *recorderworker.ReadinessReporter, daemon *recorderworker.CaptureDaemon) error {
	processCtx, err := recorderworker.TakeWorker(ctx, control, certificateFile)
	if err != nil {
		return err
	}
	err = reporter.Run(processCtx, daemon)
	if cause := context.Cause(processCtx); errors.Is(cause, recorderworker.ErrProcessReplaced) {
		slog.ErrorContext(ctx, "recorder stops: another recorder process took over this worker", "event", "recorder_process.replaced", "error", err)
		return cause
	}
	return err
}

func parseCommandBaseURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, errors.New("control-plane URL must be an HTTPS origin without credentials, query, or fragment")
	}
	parsed.Path = strings.TrimRight(parsed.Path, "/")
	parsed.RawPath = ""
	return parsed, nil
}

type httpRecorderPorts struct {
	object    *http.Client
	authority *recorderworker.ControlPlaneClient
}

func newHTTPRecorderPorts(base *url.URL, control *http.Client) (*httpRecorderPorts, error) {
	objectTransport := &http.Transport{Proxy: http.ProxyFromEnvironment, ForceAttemptHTTP2: true, MaxIdleConns: 8, MaxIdleConnsPerHost: 4, IdleConnTimeout: time.Minute}
	object := &http.Client{Transport: objectTransport, Timeout: 30 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
	authority, err := recorderworker.NewControlPlaneClientWithURLAndUploader(base, control, object)
	if err != nil {
		return nil, err
	}
	return &httpRecorderPorts{object: object, authority: authority}, nil
}

func (p *httpRecorderPorts) AccessKey(ctx context.Context, input recorderworker.CaptureKeyRequest) (recorderworker.CaptureDataKey, error) {
	authority, err := captureKeyAuthority(input)
	if err != nil {
		return recorderworker.CaptureDataKey{}, err
	}
	key, err := p.authority.AccessRecordingKey(ctx, authority)
	if err != nil {
		return recorderworker.CaptureDataKey{}, err
	}
	return recorderworker.CaptureDataKey{Plaintext: key.Plaintext, EncryptionContextDigest: key.ContextDigest}, nil
}

func (p *httpRecorderPorts) Reserve(ctx context.Context, input recorderworker.BundleReserveRequest) (recorderworker.BundleReservation, error) {
	authority, err := captureObjectAuthority(input)
	if err != nil {
		return recorderworker.BundleReservation{}, err
	}
	allocation, err := p.authority.ReserveRecordingObject(ctx, recordingobjects.ReserveInput{Authority: authority, ReservationRequestID: input.ReservationRequestID, EncryptionContextDigest: append([]byte(nil), input.EncryptionContextDigest...)})
	if err != nil {
		return recorderworker.BundleReservation{}, err
	}
	return recorderworker.BundleReservation{ReservationID: allocation.ID, Sequence: uint64(allocation.SequenceNumber), AllocationVersion: allocation.AllocationVersion, ObjectKey: allocation.ObjectKey}, nil
}

func (p *httpRecorderPorts) Finalize(ctx context.Context, input recorderworker.CaptureBundleFinalize) (recorderworker.CaptureBundleUpload, error) {
	authority, err := captureObjectAuthority(input.Authority)
	if err != nil {
		return recorderworker.CaptureBundleUpload{}, err
	}
	checksum, err := captureDigest(input.ObjectSHA256)
	if err != nil {
		return recorderworker.CaptureBundleUpload{}, fmt.Errorf("decode recording object checksum: %w", err)
	}
	manifest := input.Bundle.Manifest
	result, err := p.authority.FinalizeRecordingObject(ctx, recordingobjects.FinalizeInput{
		Authority: authority, AllocationID: input.Reservation.ReservationID,
		ExpectedByteSize: input.ObjectSize, ExpectedChecksumSHA256: checksum, ContentType: input.ContentType,
		ExpiresAt: time.Now().UTC().Add(recordingobjects.DefaultAllocationTTL), Codec: input.Codec, Layer: input.Layer,
		MonotonicStartMillis: manifest.MonotonicRange.StartMilliseconds, MonotonicEndMillis: manifest.MonotonicRange.EndMilliseconds,
		MediaStartMillis: manifest.MediaRange.StartMilliseconds, MediaEndMillis: manifest.MediaRange.EndMilliseconds,
	})
	if err != nil {
		return recorderworker.CaptureBundleUpload{}, err
	}
	return recorderworker.CaptureBundleUpload{Reservation: input.Reservation, UploadToken: result.UploadToken, SignedURL: result.UploadURL}, nil
}

func (p *httpRecorderPorts) Upload(ctx context.Context, input recorderworker.CaptureObjectUpload) error {
	return p.authority.UploadRecordingObject(ctx, input.Upload.SignedURL, input.Body)
}

func (p *httpRecorderPorts) Commit(ctx context.Context, input recorderworker.CaptureBundleCommit) error {
	authority, err := captureObjectAuthority(input.Authority)
	if err != nil {
		return err
	}
	manifestDigest, err := captureDigest(input.Bundle.ManifestDigest)
	if err != nil {
		return fmt.Errorf("decode recording bundle manifest digest: %w", err)
	}
	manifest := input.Bundle.Manifest
	committed, err := p.authority.CommitRecordingObject(ctx, recordingobjects.CommitInput{
		Authority: authority, AllocationID: input.Reservation.ReservationID, UploadToken: input.UploadToken, ManifestDigest: manifestDigest,
		MonotonicStartMillis: manifest.MonotonicRange.StartMilliseconds, MonotonicEndMillis: manifest.MonotonicRange.EndMilliseconds,
		MediaStartMillis: manifest.MediaRange.StartMilliseconds, MediaEndMillis: manifest.MediaRange.EndMilliseconds,
	})
	if err != nil {
		return err
	}
	if committed.ID != input.Reservation.ReservationID || committed.SequenceNumber != int64(input.Reservation.Sequence) || committed.AllocationVersion != input.Reservation.AllocationVersion || committed.ObjectKey != input.Reservation.ObjectKey {
		return errors.New("recording object commit response changed the reserved authority")
	}
	return nil
}

func captureKeyAuthority(input recorderworker.CaptureKeyRequest) (recordingkeys.Authority, error) {
	digest, err := captureDigest(input.EnvelopeDigest)
	if err != nil || input.CaptureEpoch > math.MaxInt64 {
		return recordingkeys.Authority{}, recorderworker.ErrInvalidCaptureAttempt
	}
	return recordingkeys.Authority{TenantID: input.TenantID, EpisodeID: input.EpisodeID, RecordingID: input.RecordingID, JobID: input.JobID, KeyHandle: input.KeyHandle, AttemptCount: input.Attempt, FencingGeneration: input.FencingGeneration, CaptureEpoch: int64(input.CaptureEpoch), EnvelopeDigest: digest, LeaseToken: input.LeaseToken, LeaseOwner: input.LeaseOwner, LeaseExpiresAt: input.LeaseExpiresAt}, nil
}

func captureObjectAuthority(input recorderworker.BundleReserveRequest) (recordingobjects.Authority, error) {
	digest, err := captureDigest(input.EnvelopeDigest)
	if err != nil || input.CaptureEpoch > math.MaxInt64 {
		return recordingobjects.Authority{}, recorderworker.ErrInvalidCaptureAttempt
	}
	return recordingobjects.Authority{TenantID: input.TenantID, EpisodeID: input.EpisodeID, RecordingID: input.RecordingID, JobID: input.JobID, ObjectHandle: input.ObjectHandle, AttemptCount: input.Attempt, FencingGeneration: input.FencingGeneration, CaptureEpoch: int64(input.CaptureEpoch), EnvelopeDigest: digest, LeaseToken: input.LeaseToken, LeaseOwner: input.LeaseOwner, LeaseExpiresAt: input.LeaseExpiresAt}, nil
}

func captureDigest(value string) ([]byte, error) {
	if value != strings.ToLower(value) {
		return nil, errors.New("digest is not canonical")
	}
	decoded, err := hex.DecodeString(value)
	if err != nil || len(decoded) != sha256.Size {
		return nil, errors.New("digest must be a lowercase SHA-256 value")
	}
	return decoded, nil
}

func (p *httpRecorderPorts) Ready(ctx context.Context, input recorderworker.CaptureReadyEvent) error {
	return p.authority.ReportCaptureReady(ctx, input)
}

func (p *httpRecorderPorts) Stopped(ctx context.Context, input recorderworker.CaptureStoppedEvent) error {
	return p.authority.ReportCaptureStopped(ctx, input)
}

var _ recorderworker.CaptureKeyPort = (*httpRecorderPorts)(nil)
var _ recorderworker.CaptureObjectPort = (*httpRecorderPorts)(nil)
var _ recorderworker.CaptureBundleSink = (*httpRecorderPorts)(nil)
var _ recorderworker.CaptureLifecyclePort = (*httpRecorderPorts)(nil)

// parseKeyFrameInterval reads the periodic keyframe request interval. Empty or
// zero turns it off; anything shorter than two seconds would mostly add
// sender bandwidth, so it is rejected.
// parseCaptureTapPath reads SFU_CAPTURE_TAP_PATH. Empty keeps WebRTC capture;
// a set path must be absolute, because it names a socket on a mount the SFU shares.
func parseCaptureTapPath(value string) (string, error) {
	value = strings.TrimSpace(value)
	if value != "" && !filepath.IsAbs(value) {
		return "", fmt.Errorf("--capture-tap-path or SFU_CAPTURE_TAP_PATH must be an absolute socket path, got %q", value)
	}
	return value, nil
}

func parseKeyFrameInterval(value string) (time.Duration, error) {
	value = strings.TrimSpace(value)
	if value == "" || value == "0" {
		return 0, nil
	}
	interval, err := time.ParseDuration(value)
	if err != nil || interval < 2*time.Second || interval > 10*time.Minute {
		return 0, fmt.Errorf("--keyframe-interval or CHALK_RECORDER_KEYFRAME_INTERVAL must be 0 or a duration from 2s to 10m, got %q", value)
	}
	return interval, nil
}

func parseCaptureSlots(value string) (int, error) {
	if value == "" {
		return 1, nil
	}
	slots, err := strconv.Atoi(value)
	if err != nil || slots < 1 {
		return 0, errors.New("--slots or CHALK_RECORDER_CAPTURE_SLOTS must be a positive integer")
	}
	return slots, nil
}

// parseClaimPoll reads how long an idle worker waits between claims. Empty keeps the daemon default.
func parseClaimPoll(value string) (time.Duration, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0, nil
	}
	wait, err := time.ParseDuration(value)
	if err != nil || wait < 100*time.Millisecond || wait > 10*time.Second {
		return 0, fmt.Errorf("--claim-poll or CHALK_RECORDER_CLAIM_POLL must be a duration from 100ms to 10s, got %q", value)
	}
	return wait, nil
}
