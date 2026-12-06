package postgres_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/recordingkeys"
	"github.com/q9labs/chalk/apps/api/internal/recordinglifecycle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type presentationManifestFailureStore struct {
	objects map[string][]byte
	deleted []string
}

func newPresentationManifestFailureStore() *presentationManifestFailureStore {
	return &presentationManifestFailureStore{objects: map[string][]byte{}}
}

func (s *presentationManifestFailureStore) PutObject(_ context.Context, input objectstorage.PutObjectInput) (objectstorage.Object, error) {
	if strings.Contains(input.Key, "/assets-") {
		return objectstorage.Object{}, objectstorage.ErrProviderFailed
	}
	body, err := io.ReadAll(input.Body)
	if err != nil {
		return objectstorage.Object{}, err
	}
	s.objects[input.Key] = body
	return objectstorage.Object{Key: input.Key, ETag: "etag", VersionID: "version", ContentType: input.ContentType, Size: int64(len(body))}, nil
}

func (s *presentationManifestFailureStore) GetObject(_ context.Context, key string) (objectstorage.ObjectReader, error) {
	body, ok := s.objects[key]
	if !ok {
		return objectstorage.ObjectReader{}, objectstorage.ErrObjectNotFound
	}
	return objectstorage.ObjectReader{
		Object: objectstorage.Object{Key: key, ETag: "etag", VersionID: "version", ContentType: "application/json", Size: int64(len(body))},
		Body:   io.NopCloser(bytes.NewReader(body)),
	}, nil
}

func (s *presentationManifestFailureStore) InspectObject(context.Context, string) (objectstorage.ObjectFacts, error) {
	return objectstorage.ObjectFacts{}, objectstorage.ErrStoreUnavailable
}

func (s *presentationManifestFailureStore) DeleteObject(_ context.Context, key string) error {
	s.deleted = append(s.deleted, key)
	if _, ok := s.objects[key]; !ok {
		return objectstorage.ErrObjectNotFound
	}
	delete(s.objects, key)
	return nil
}

func (s *presentationManifestFailureStore) ListObjectKeys(_ context.Context, prefix string) ([]string, error) {
	var keys []string
	for key := range s.objects {
		if strings.HasPrefix(key, prefix) {
			keys = append(keys, key)
		}
	}
	return keys, nil
}

func (s *presentationManifestFailureStore) CreateUploadURL(context.Context, objectstorage.CreateUploadURLInput) (objectstorage.SignedURL, error) {
	return objectstorage.SignedURL{}, objectstorage.ErrStoreUnavailable
}

func (s *presentationManifestFailureStore) CreateDownloadURL(context.Context, objectstorage.CreateDownloadURLInput) (objectstorage.SignedURL, error) {
	return objectstorage.SignedURL{}, objectstorage.ErrStoreUnavailable
}

func (s *presentationManifestFailureStore) CreateDeleteURL(context.Context, objectstorage.CreateDeleteURLInput) (objectstorage.SignedURL, error) {
	return objectstorage.SignedURL{}, objectstorage.ErrStoreUnavailable
}

func TestRecordingDeleteRemovesPresentationObjectsAfterManifestCompletionFailure(t *testing.T) {
	ctx := t.Context()
	tx, repository, identity := newCaptureRetryFixture(t)
	defer tx.Rollback(ctx)
	queries := sqlc.New(tx)
	store := newPresentationManifestFailureStore()
	freezer, err := recordingpresentation.NewFreezer(postgres.NewRecordingPresentationCompletionSourceRepository(queries), store)
	if err != nil {
		t.Fatal(err)
	}
	repository = repository.WithRecordingPresentationFreezer(freezer)
	lifecycle := postgres.NewRecordingLifecycleRepositoryWithTransactor(captureRetryTransaction{tx})

	startOperationID := newCaptureRetryID(t)
	startDigest := sha256.Sum256([]byte("capture completion proof start"))
	execCleanupFixture(t, tx, `insert into sync_external_operations(tenant_id,space_id,episode_id,external_operation_id,request_key,request_fingerprint,operation_name,recording_id,payload,status,completed_at)
		values($1,$2,$3,$4,'start-capture-completion-proof',$5,'start_recording',$6,'{}','applied',now())`, identity.TenantID.Bytes(), identity.SpaceID.Bytes(), identity.EpisodeID.Bytes(), startOperationID.Bytes(), startDigest[:], identity.RecordingID.Bytes())
	execCleanupFixture(t, tx, `insert into sync_recordings(tenant_id,space_id,episode_id,recording_id,status,generation,start_external_operation_id)
		values($1,$2,$3,$4,'starting',1,$5)`, identity.TenantID.Bytes(), identity.SpaceID.Bytes(), identity.EpisodeID.Bytes(), identity.RecordingID.Bytes(), startOperationID.Bytes())

	renderJobID := newCaptureRetryID(t)
	for attempt := 1; attempt <= 4; attempt++ {
		leaseToken := fmt.Sprintf("completion-token-%d", attempt)
		claim, err := repository.Claim(ctx, recordingpipeline.ClaimInput{
			ClaimRequestID: newCaptureRetryID(t), Kind: recordingpipeline.JobKindCapture, SupportsCompletionOnly: true,
			Owner: "completion-worker", LeaseToken: leaseToken, LeaseFor: time.Minute,
		})
		if err != nil {
			t.Fatalf("claim completion attempt %d: %v", attempt, err)
		}
		if claim.Authority == nil {
			t.Fatalf("claim completion attempt %d without authority", attempt)
		}
		if attempt == 1 && claim.CompletionOnly {
			t.Fatal("first capture claim unexpectedly completion-only")
		}
		if attempt > 1 && !claim.CompletionOnly {
			t.Fatalf("completion retry %d was not completion-only", attempt)
		}
		lease := recordingpipeline.LeaseInput{
			JobID: claim.ID, AttemptCount: claim.AttemptCount, FencingGeneration: claim.FencingGeneration,
			CaptureEpoch: claim.CaptureEpoch, EnvelopeDigest: claim.Authority.EnvelopeDigest,
			LeaseToken: leaseToken, LeaseOwner: "completion-worker",
		}
		if attempt == 1 {
			if claim.LeaseExpiresAt == nil {
				t.Fatal("first capture claim has no lease expiry")
			}
			readyAt := time.Now().UTC()
			if _, err := lifecycle.PublishReady(ctx, recordinglifecycle.ReadyInput{
				Authority: recordinglifecycle.Authority{
					TenantID: identity.TenantID.String(), SpaceID: identity.SpaceID.String(), EpisodeID: identity.EpisodeID.String(),
					RecordingID: identity.RecordingID.String(), JobID: claim.ID.String(), AttemptCount: claim.AttemptCount,
					FencingGeneration: claim.FencingGeneration, CaptureEpoch: claim.CaptureEpoch, EnvelopeDigest: claim.Authority.EnvelopeDigest,
					LeaseOwner: "completion-worker", LeaseToken: leaseToken, LeaseExpiresAt: *claim.LeaseExpiresAt,
				},
				RequestKey: "capture-ready-proof-0001", ReadyAt: readyAt,
			}); err != nil {
				t.Fatalf("publish capture ready through lifecycle repository: %v", err)
			}
			bundleID := newCaptureRetryID(t)
			bundleKey := fmt.Sprintf("tenants/%s/recordings/%s/capture/%d/bundles/0/%s.bundle", identity.TenantID, identity.RecordingID, claim.CaptureEpoch, bundleID)
			bundleDigest := sha256.Sum256([]byte("capture completion proof bundle"))
			if _, err := repository.InsertBundle(ctx, recordingpipeline.BundleInput{
				ID: bundleID, TenantID: identity.TenantID, RecordingID: identity.RecordingID, CaptureJobID: claim.ID,
				SequenceNumber: 0, FencingGeneration: claim.FencingGeneration, AttemptCount: claim.AttemptCount,
				LeaseToken: leaseToken, LeaseOwner: "completion-worker", CaptureEpoch: claim.CaptureEpoch,
				EnvelopeDigest: claim.Authority.EnvelopeDigest, ObjectKey: bundleKey,
				ContentType: "application/vnd.chalk.recording-bundle+json", Codec: "opus", ByteSize: 1,
				Checksum: bundleDigest[:], MonotonicStartMillis: 0, MonotonicEndMillis: 1000, MediaStartMillis: 0, MediaEndMillis: 1000,
			}); err != nil {
				t.Fatalf("insert capture bundle through pipeline repository: %v", err)
			}
			keyHandle := newCaptureRetryID(t)
			keyAuthority := recordingkeys.Authority{
				TenantID: identity.TenantID.String(), EpisodeID: identity.EpisodeID.String(), RecordingID: identity.RecordingID.String(),
				JobID: claim.ID.String(), KeyHandle: keyHandle.String(), AttemptCount: claim.AttemptCount,
				FencingGeneration: claim.FencingGeneration, CaptureEpoch: claim.CaptureEpoch, EnvelopeDigest: claim.Authority.EnvelopeDigest,
				LeaseToken: leaseToken, LeaseOwner: "completion-worker", LeaseExpiresAt: *claim.LeaseExpiresAt,
			}
			encryptionContext := keyAuthority.Context("test")
			if err := postgres.NewRecordingKeyRepository(queries).Save(ctx, recordingkeys.Record{
				Authority: keyAuthority, CiphertextBlob: []byte("capture completion proof data key"),
				EncryptionContext: encryptionContext, ContextDigest: encryptionContext.Digest(),
			}); err != nil {
				t.Fatalf("save capture data key through key repository: %v", err)
			}
			if _, err := repository.RequestStop(ctx, identity.TenantID, identity.EpisodeID, identity.RecordingID, newCaptureRetryID(t)); err != nil {
				t.Fatalf("request capture stop through pipeline repository: %v", err)
			}
		}
		if _, err := repository.CompleteCapture(ctx, lease, renderJobID); err == nil || !strings.Contains(err.Error(), "store recording presentation asset manifest") {
			t.Fatalf("capture completion attempt %d err = %v, want manifest PUT failure", attempt, err)
		}
		var availableAt time.Time
		if err := tx.QueryRow(ctx, `select now()`).Scan(&availableAt); err != nil {
			t.Fatal(err)
		}
		failed, err := repository.Fail(ctx, recordingpipeline.FailureInput{
			LeaseInput: lease, AvailableAt: availableAt, ErrorCode: "capture_completion_failed", ErrorDetail: "manifest PUT failed",
		})
		if err != nil {
			t.Fatalf("fail capture completion attempt %d: %v", attempt, err)
		}
		if attempt < 4 && failed.State != recordingpipeline.JobStatePending {
			t.Fatalf("capture completion attempt %d state = %s, want retry pending", attempt, failed.State)
		}
		if attempt == 4 && failed.State != recordingpipeline.JobStateTerminalFailure {
			t.Fatalf("capture completion retry limit state = %s, want terminal failure", failed.State)
		}
	}
	presentationObjects := 0
	for key := range store.objects {
		if strings.Contains(key, "/presentation/") {
			presentationObjects++
		}
	}
	if presentationObjects == 0 {
		t.Fatal("manifest failure fixture wrote no presentation objects")
	}
	if err := recordings.NewService(postgres.NewRecordingRepositoryWithPool(queries, nestedTransactor{tx})).Delete(ctx, identity.TenantID, identity.RecordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("delete recording after completion failure: %v", err)
	}
	if _, err := runRecordingDeleteCleanup(t, tx, objectstorage.NewService(store)); err != nil {
		t.Fatalf("run recording delete cleanup: %v", err)
	}
	for key := range store.objects {
		if strings.Contains(key, "/presentation/") {
			t.Fatalf("presentation object %q remained after recording deletion; deleted=%v", key, store.deleted)
		}
	}
}

func TestStandaloneTranscriptDeleteKeepsTombstoneVisible(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixtureWithMode(t, false, "render", "on_demand", false)
	defer tx.Rollback(ctx)
	var tenant [16]byte
	if err := tx.QueryRow(ctx, `select tenant_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	tenantID := utilities.IDFromBytes(tenant)
	transcriptID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, tx, `insert into transcriptions (id, tenant_id, recording_id, space_id, episode_id, status, languages)
		select $1, tenant_id, id, space_id, episode_id, 'complete', array['en'] from recordings where id = $2`, transcriptID.Bytes(), fixture.recordingID.Bytes())
	repository := postgres.NewTranscriptRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx})
	deleted, err := repository.Delete(ctx, tenantID, transcriptID)
	if err != nil {
		t.Fatalf("delete standalone transcript: %v", err)
	}
	if deleted.Status != "deleted" || deleted.DeletedAt == nil {
		t.Fatalf("delete response = status:%q deleted_at:%v, want tombstone", deleted.Status, deleted.DeletedAt)
	}
	metadata, err := repository.Get(ctx, tenantID, transcriptID)
	if err != nil {
		t.Fatalf("get deleted transcript: %v", err)
	}
	if metadata.Status != "deleted" || metadata.DeletedAt == nil {
		t.Fatalf("metadata response = status:%q deleted_at:%v, want deleted tombstone", metadata.Status, metadata.DeletedAt)
	}
	page, err := pagination.NewPageRequest(10, nil)
	if err != nil {
		t.Fatal(err)
	}
	list, err := repository.List(ctx, tenantID, fixture.recordingID, page)
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Transcripts) != 1 || list.Transcripts[0].Status != "deleted" {
		t.Fatalf("list after standalone transcript delete = %+v, want one deleted tombstone", list.Transcripts)
	}
}
