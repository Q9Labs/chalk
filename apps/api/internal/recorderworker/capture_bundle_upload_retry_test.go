package recorderworker

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
)

// flakyObjects fails its first uploads with the given errors, then stores the object.
type flakyObjects struct {
	failures []error
	uploads  int
}

func (o *flakyObjects) Upload(context.Context, CaptureObjectUpload) error {
	o.uploads++
	if len(o.failures) == 0 {
		return nil
	}
	err := o.failures[0]
	o.failures = o.failures[1:]
	return err
}

func storageStatus(status int) error {
	return fmt.Errorf("%w: %w", ErrRecordingObjectUpload, classifyHTTPError(status))
}

func retryWriter(t *testing.T, objects CaptureObjectPort) (*captureBundleWriter, *[]time.Duration, *bytes.Buffer) {
	t.Helper()
	var waits []time.Duration
	previous := uploadRetryWait
	uploadRetryWait = func(_ context.Context, wait time.Duration) error { waits = append(waits, wait); return nil }
	var logs bytes.Buffer
	previousLog := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { uploadRetryWait = previous; slog.SetDefault(previousLog) })
	return &captureBundleWriter{attempt: &PionCaptureAttempt{objects: objects}}, &waits, &logs
}

func uploadFor(expiresIn time.Duration) CaptureObjectUpload {
	return CaptureObjectUpload{Upload: CaptureBundleUpload{Reservation: BundleReservation{Sequence: 341}, SignedURL: objectstorage.SignedURL{Method: http.MethodPut, URL: "https://storage.test/secret-path?X-Amz-Signature=abc", ExpiresAt: time.Now().Add(expiresIn)}}}
}

func TestABundleUploadThatFailsThenSucceedsIsRetriedInPlace(t *testing.T) {
	objects := &flakyObjects{failures: []error{storageStatus(http.StatusServiceUnavailable), TransportError{Err: errors.New("connection reset")}}}
	writer, waits, logs := retryWriter(t, objects)
	if err := writer.uploadPendingObject(t.Context(), uploadFor(15*time.Minute)); err != nil {
		t.Fatalf("upload: %v", err)
	}
	if objects.uploads != 3 || len(*waits) != 2 || (*waits)[1] != 2*(*waits)[0] {
		t.Fatalf("uploads=%d waits=%v, want 3 uploads with a doubling wait", objects.uploads, *waits)
	}
	for _, want := range []string{"status_class=5xx", "status_class=transport", "sequence=341"} {
		if !strings.Contains(logs.String(), want) {
			t.Fatalf("log %q lacks %s", logs.String(), want)
		}
	}
	if strings.Contains(logs.String(), "storage.test") || strings.Contains(logs.String(), "Signature") {
		t.Fatalf("log names the signed URL: %q", logs.String())
	}
}

func TestABundleUploadStopsRetryingBeforeTheSignedURLExpires(t *testing.T) {
	failures := make([]error, 50)
	for index := range failures {
		failures[index] = storageStatus(http.StatusBadGateway)
	}
	objects := &flakyObjects{failures: failures}
	writer, _, logs := retryWriter(t, objects)
	err := writer.uploadPendingObject(t.Context(), uploadFor(uploadRetryMargin+2*time.Second))
	if !errors.Is(err, ErrControlPlaneRetryable) || objects.uploads < 2 || objects.uploads > 4 {
		t.Fatalf("err=%v uploads=%d, want a retryable failure after a few tries inside the URL's life", err, objects.uploads)
	}
	if !strings.Contains(logs.String(), "retrying=false") {
		t.Fatalf("the last failure does not say it gave up: %q", logs.String())
	}
}

func TestARefusedBundleUploadIsNotRetried(t *testing.T) {
	objects := &flakyObjects{failures: []error{storageStatus(http.StatusForbidden)}}
	writer, waits, logs := retryWriter(t, objects)
	if err := writer.uploadPendingObject(t.Context(), uploadFor(15*time.Minute)); err == nil || objects.uploads != 1 || len(*waits) != 0 {
		t.Fatalf("err=%v uploads=%d waits=%v, want one refused upload", err, objects.uploads, *waits)
	}
	if !strings.Contains(logs.String(), "status_class=4xx") {
		t.Fatalf("log %q lacks the 4xx class", logs.String())
	}
}

func TestABundleUploadRetryAnsweredWith412IsTreatedAsStored(t *testing.T) {
	// The first PUT stored the object but its response was lost; the create-only URL refuses the retry.
	objects := &flakyObjects{failures: []error{TransportError{Err: errors.New("connection reset")}, storageStatus(http.StatusPreconditionFailed)}}
	writer, _, _ := retryWriter(t, objects)
	if err := writer.uploadPendingObject(t.Context(), uploadFor(15*time.Minute)); err != nil || objects.uploads != 2 {
		t.Fatalf("err=%v uploads=%d, want the 412 to hand over to the commit", err, objects.uploads)
	}
}

// missingObjectCommits answers a commit without a stored object the way the API does, and records each
// commit's lease token.
type missingObjectCommits struct {
	*captureFinalizeReplayStorage
	leaseTokens []string
}

func (s *missingObjectCommits) Commit(ctx context.Context, input CaptureBundleCommit) error {
	s.leaseTokens = append(s.leaseTokens, input.Authority.LeaseToken)
	if !s.objectPresent {
		s.commitCalls++
		return HTTPError{Status: http.StatusNotFound, Code: "bundle.object_missing", Terminal: true}
	}
	return s.captureFinalizeReplayStorage.Commit(ctx, input)
}

func TestCaptureBundleWriterUploadsAgainWhenTheCommitFindsNoObject(t *testing.T) {
	now := time.Unix(100, 0).UTC()
	storage := newCaptureFinalizeReplayStorage(t, now)
	writer := newCaptureFinalizeReplayWriter(t, now, storage)
	commits := &missingObjectCommits{captureFinalizeReplayStorage: storage}
	writer.attempt.bundles = commits

	uploadCtx, cancelUpload := context.WithCancel(context.Background())
	first := make(chan error, 1)
	go func() { first <- writer.persist(uploadCtx) }()
	select {
	case <-storage.firstUploadStarted:
	case <-time.After(time.Second):
		t.Fatal("first upload did not start")
	}
	cancelUpload()
	if err := <-first; !errors.Is(err, context.Canceled) {
		t.Fatalf("lost upload error = %v", err)
	}
	// A heartbeat renews the lease while the bundle waits; the commit must carry the renewed lease.
	writer.attempt.mu.Lock()
	writer.attempt.lease.Token = "renewed"
	writer.attempt.mu.Unlock()
	if err := writer.persist(context.Background()); err != nil {
		t.Fatalf("resume after a missing object: %v", err)
	}
	if storage.uploadCalls != 2 || storage.commitCalls != 2 || !storage.objectCommitted {
		t.Fatalf("upload/commit calls = %d/%d committed=%v, want the resume to upload again and commit", storage.uploadCalls, storage.commitCalls, storage.objectCommitted)
	}
	if got := commits.leaseTokens; got[len(got)-1] != "renewed" {
		t.Fatalf("commit lease tokens = %v, want the renewed lease", got)
	}
}
