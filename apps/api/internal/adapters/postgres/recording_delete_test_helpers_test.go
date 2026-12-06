package postgres_test

import (
	"context"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
)

type recordingDeleteObjectFake struct {
	objects  map[string][]byte
	deleted  []string
	failures map[string]error
}

func newRecordingDeleteObjectFake(keys ...string) *recordingDeleteObjectFake {
	fake := &recordingDeleteObjectFake{objects: map[string][]byte{}}
	for _, key := range keys {
		fake.objects[key] = []byte("object")
	}
	return fake
}

func (f *recordingDeleteObjectFake) DeleteObject(_ context.Context, key string) error {
	if err, fail := f.failures[key]; fail {
		return err
	}
	f.deleted = append(f.deleted, key)
	if _, ok := f.objects[key]; !ok {
		return objectstorage.ErrObjectNotFound
	}
	delete(f.objects, key)
	return nil
}

func (f *recordingDeleteObjectFake) ListObjectKeys(_ context.Context, prefix string) ([]string, error) {
	var keys []string
	for key := range f.objects {
		if strings.HasPrefix(key, prefix) {
			keys = append(keys, key)
		}
	}
	return keys, nil
}

func (f *recordingDeleteObjectFake) PutObject(context.Context, objectstorage.PutObjectInput) (objectstorage.Object, error) {
	return objectstorage.Object{}, objectstorage.ErrStoreUnavailable
}
func (f *recordingDeleteObjectFake) GetObject(context.Context, string) (objectstorage.ObjectReader, error) {
	return objectstorage.ObjectReader{}, objectstorage.ErrStoreUnavailable
}
func (f *recordingDeleteObjectFake) InspectObject(context.Context, string) (objectstorage.ObjectFacts, error) {
	return objectstorage.ObjectFacts{}, objectstorage.ErrStoreUnavailable
}
func (f *recordingDeleteObjectFake) CreateUploadURL(context.Context, objectstorage.CreateUploadURLInput) (objectstorage.SignedURL, error) {
	return objectstorage.SignedURL{}, objectstorage.ErrStoreUnavailable
}
func (f *recordingDeleteObjectFake) CreateDownloadURL(context.Context, objectstorage.CreateDownloadURLInput) (objectstorage.SignedURL, error) {
	return objectstorage.SignedURL{}, objectstorage.ErrStoreUnavailable
}
func (f *recordingDeleteObjectFake) CreateDeleteURL(context.Context, objectstorage.CreateDeleteURLInput) (objectstorage.SignedURL, error) {
	return objectstorage.SignedURL{}, objectstorage.ErrStoreUnavailable
}

func runRecordingDeleteCleanup(t *testing.T, tx pgx.Tx, objects objectstorage.Service) (transcripts.LocalCleanupResult, error) {
	t.Helper()
	worker := transcripts.NewLocalCleanupWorker(postgres.NewTranscriptRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx}), objects)
	return worker.Run(t.Context())
}
