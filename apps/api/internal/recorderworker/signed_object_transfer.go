package recorderworker

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordingrender"
)

// SignedObjectTransfer moves render object bytes over the object-scoped signed
// URLs the API grants. Client must not follow redirects.
type SignedObjectTransfer struct {
	Client *http.Client
}

func (t SignedObjectTransfer) UploadRenderObject(ctx context.Context, signed objectstorage.SignedURL, reader io.Reader, byteSize int64) error {
	if t.Client == nil || reader == nil || signed.Method != http.MethodPut || byteSize <= 0 || !signed.ExpiresAt.After(time.Now().UTC()) {
		return ErrInvalidControlPlaneRequest
	}
	endpoint, err := validateRecordingUploadURL(signed.URL)
	if err != nil {
		return ErrInvalidControlPlaneRequest
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPut, endpoint.String(), io.LimitReader(reader, byteSize+1))
	if err != nil {
		return ProtocolError{Err: err}
	}
	request.ContentLength = byteSize
	if err := applySignedObjectHeaders(request, signed.SignedHeader); err != nil {
		return err
	}
	response, err := t.Client.Do(request)
	if err != nil {
		return TransportError{Err: errors.Join(ErrRecordingObjectUpload, err)}
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("%w: %w", ErrRecordingObjectUpload, classifyHTTPError(response.StatusCode))
	}
	return nil
}

func (t SignedObjectTransfer) DownloadRenderObject(ctx context.Context, object recordingrender.DownloadableObject, outputPath string) error {
	if t.Client == nil || !downloadableObject(object) || strings.TrimSpace(outputPath) == "" {
		return ErrInvalidControlPlaneRequest
	}
	endpoint, err := validateRecordingUploadURL(object.Download.URL)
	if err != nil {
		return ErrInvalidControlPlaneRequest
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return ProtocolError{Err: err}
	}
	if err := applySignedObjectHeaders(request, object.Download.SignedHeaders); err != nil {
		return err
	}
	response, err := t.Client.Do(request)
	if err != nil {
		return TransportError{Err: err}
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
		return classifyHTTPError(response.StatusCode)
	}
	return writeVerifiedObject(response.Body, object, outputPath)
}

func downloadableObject(object recordingrender.DownloadableObject) bool {
	return object.Download.Method == http.MethodGet && object.ByteSize > 0 && len(object.SHA256) == sha256.Size && object.Download.ExpiresAt.After(time.Now().UTC())
}

// writeVerifiedObject stores body at outputPath only when its size and digest
// match the authority's facts, and removes a partial or mismatched file.
func writeVerifiedObject(body io.Reader, object recordingrender.DownloadableObject, outputPath string) error {
	file, err := os.OpenFile(outputPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	remove := true
	defer func() {
		_ = file.Close()
		if remove {
			_ = os.Remove(outputPath)
		}
	}()
	hash := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(file, hash), io.LimitReader(body, object.ByteSize+1))
	if copyErr != nil || written != object.ByteSize || !bytes.Equal(hash.Sum(nil), object.SHA256) {
		return errors.New("downloaded recording render object facts do not match authority")
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	remove = false
	return nil
}
