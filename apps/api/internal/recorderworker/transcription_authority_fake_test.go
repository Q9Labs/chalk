package recorderworker

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"os"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordingrender"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// transcriptionAuthorityFake is the render authority an in-process
// transcription attempt talks to: it serves the stored presentation and
// encrypted bundles, hands out the capture key, and keeps what is uploaded.
type transcriptionAuthorityFake struct {
	t        *testing.T
	input    recordingrender.ResolvedInput
	key      recordingrender.DataKey
	objects  map[string][]byte
	reserved map[utilities.ID]recordingrender.FinalizeObjectInput
	keys     map[utilities.ID]string
	commit   *recordingrender.TranscriptionPreparationInput
}

func (f *transcriptionAuthorityFake) ResolveRenderInput(context.Context, recordingrender.Authority) (recordingrender.ResolvedInput, error) {
	return f.input, nil
}

func (f *transcriptionAuthorityFake) AccessRenderKey(_ context.Context, input recordingrender.AccessKeyInput) (recordingrender.DataKey, error) {
	key := f.key
	key.Plaintext = bytes.Clone(f.key.Plaintext)
	if input.CaptureEpoch != key.CaptureEpoch {
		return recordingrender.DataKey{}, errors.New("unknown capture epoch")
	}
	return key, nil
}

func (f *transcriptionAuthorityFake) DownloadRenderObject(_ context.Context, object recordingrender.DownloadableObject, path string) error {
	value, ok := f.objects[object.ObjectKey]
	if !ok {
		return errors.New("missing object " + object.ObjectKey)
	}
	return os.WriteFile(path, value, 0o600)
}

func (f *transcriptionAuthorityFake) ReserveRenderObject(_ context.Context, input recordingrender.ReserveObjectInput) (recordingrender.ReservedObject, error) {
	id := input.ReservationRequestID
	f.keys[id] = "render/" + string(input.Purpose) + "/" + id.String()
	return recordingrender.ReservedObject{AllocationID: id, ObjectKey: f.keys[id], Purpose: input.Purpose, AllocationVersion: 1}, nil
}

func (f *transcriptionAuthorityFake) FinalizeRenderObject(_ context.Context, input recordingrender.FinalizeObjectInput) (recordingrender.FinalizedObject, error) {
	f.reserved[input.AllocationID] = input
	return recordingrender.FinalizedObject{
		ReservedObject: recordingrender.ReservedObject{AllocationID: input.AllocationID, ObjectKey: f.keys[input.AllocationID], Purpose: input.Purpose, AllocationVersion: 1},
		UploadToken:    input.AllocationID.String(), Upload: objectstorage.SignedURL{Method: "PUT", URL: f.keys[input.AllocationID]},
	}, nil
}

func (f *transcriptionAuthorityFake) UploadRenderObject(_ context.Context, url objectstorage.SignedURL, body io.Reader, size int64) error {
	value, err := io.ReadAll(body)
	if err != nil || int64(len(value)) != size {
		return errors.Join(err, errors.New("short upload"))
	}
	f.objects[url.URL] = value
	return nil
}

func (f *transcriptionAuthorityFake) CommitRenderObject(_ context.Context, input recordingrender.CommitObjectInput) (recordingrender.CommittedObject, error) {
	finalized := f.reserved[input.AllocationID]
	value := f.objects[f.keys[input.AllocationID]]
	checksum := sha256.Sum256(value)
	if !bytes.Equal(checksum[:], finalized.SHA256) {
		return recordingrender.CommittedObject{}, errors.New("uploaded bytes differ from finalized facts")
	}
	return recordingrender.CommittedObject{
		ReservedObject: recordingrender.ReservedObject{AllocationID: input.AllocationID, ObjectKey: f.keys[input.AllocationID], Purpose: finalized.Purpose, AllocationVersion: 1},
		Object: recordingrender.ObjectFacts{ObjectKey: f.keys[input.AllocationID], ObjectVersion: "v1", ObjectETag: "etag-" + input.AllocationID.String(),
			ContentType: finalized.ContentType, ByteSize: int64(len(value)), SHA256: checksum[:]},
		DurationMillis: finalized.DurationMillis, CommittedAt: time.Now(),
	}, nil
}

func (f *transcriptionAuthorityFake) CommitRender(context.Context, recordingrender.CommitInput) (recordingrender.CommitResult, error) {
	f.t.Fatal("a transcription attempt committed a render")
	return recordingrender.CommitResult{}, nil
}

func (f *transcriptionAuthorityFake) CommitTranscriptionPreparation(_ context.Context, input recordingrender.TranscriptionPreparationInput) (*recordingrender.TranscriptionResult, error) {
	digest, err := recordingrender.TranscriptionPreparationDigest(input)
	if err != nil || !bytes.Equal(digest, input.CommitDigest) {
		return nil, errors.Join(err, errors.New("commit digest mismatch"))
	}
	f.commit = &input
	return &recordingrender.TranscriptionResult{}, nil
}
