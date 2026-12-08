package main

import (
	"context"
	"crypto/sha256"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type fakeStore map[string]int64

func (store fakeStore) InspectObject(_ context.Context, key string) (objectstorage.ObjectFacts, error) {
	size, ok := store[key]
	if !ok {
		return objectstorage.ObjectFacts{}, objectstorage.ErrObjectNotFound
	}
	return objectstorage.ObjectFacts{Object: objectstorage.Object{Key: key, Size: size}}, nil
}

type failedTranscript struct {
	tx           pgx.Tx
	transcriptID utilities.ID
	recordingID  utilities.ID
	tenantID     utilities.ID
	keys         map[string]int64
}

// seedFailedTranscript reproduces 2026-12-07: a three-chunk Transcript where one chunk completed, one
// dead-lettered on a provider refusal and one was cancelled with it, with its source waiting for cleanup.
func seedFailedTranscript(t *testing.T) failedTranscript {
	t.Helper()
	if testing.Short() {
		t.Skip("postgres integration")
	}
	ctx := t.Context()
	url := os.Getenv(config.DatabaseURL)
	if url == "" {
		url = config.DefaultDatabaseURL
	}
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Skipf("postgres unavailable: %v", err)
	}
	t.Cleanup(pool.Close)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Skipf("postgres unavailable: %v", err)
	}
	t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	id := func() utilities.ID {
		value, err := utilities.NewID()
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	tenant, space, episode := id(), id(), id()
	f := failedTranscript{tx: tx, transcriptID: id(), recordingID: id(), keys: map[string]int64{"manifest.json": 1}, tenantID: tenant}
	digest := sha256.Sum256([]byte("redrive"))
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := tx.Exec(ctx, query, args...); err != nil {
			t.Fatalf("%s: %v", query[:40], err)
		}
	}
	exec(`insert into tenants(id,name) values($1,'transcript redrive')`, tenant.Bytes())
	exec(`insert into spaces(id,name,tenant_id,slug,media_plane) values($1,'transcript redrive',$2,$3,'chalk_sfu')`, space.Bytes(), tenant.Bytes(), "redrive-"+space.String())
	exec(`insert into episodes(id,status,space_id,tenant_id,config_snapshot) values($1,'ended',$2,$3,'{}')`, episode.Bytes(), space.Bytes(), tenant.Bytes())
	exec(`insert into recordings(id,tenant_id,space_id,episode_id,status,storage_provider,metadata) values($1,$2,$3,$4,'completed','r2','{}')`, f.recordingID.Bytes(), tenant.Bytes(), space.Bytes(), episode.Bytes())
	exec(`insert into transcriptions(id,tenant_id,recording_id,space_id,episode_id,status,languages) values($1,$2,$3,$4,$5,'terminal_failure','{en}')`, f.transcriptID.Bytes(), tenant.Bytes(), f.recordingID.Bytes(), space.Bytes(), episode.Bytes())
	exec(`insert into recording_transcription_sources (recording_id, tenant_id, generation, commit_digest, presentation_sha256, manifest_key,
			manifest_sha256, manifest_size, manifest_content_type, schema_version, status, committed_at, expires_at, cleanup_due_at)
		values ($1, $2, 1, $3, $3, 'manifest.json', $3, 1, 'application/json', 1, 'cleanup_pending', now() - interval '1 hour', now() + interval '4 hours', now() - interval '1 minute')`,
		f.recordingID.Bytes(), tenant.Bytes(), digest[:])
	for index, state := range []string{"completed", "dead_letter", "cancelled"} {
		chunk, key := id(), "chunk-"+state+".flac"
		f.keys[key] = 100
		exec(`insert into transcript_chunks (id, transcript_id, tenant_id, chunk_index, generation, start_ms, end_ms, identity_kind, track_class, storage_key, result_key, checksum, size, content_type)
			values ($1, $2, $3, $4, 1, 0, 1000, 'shared', 'system-audio', $5, $6, $7, 100, 'audio/flac')`, chunk.Bytes(), f.transcriptID.Bytes(), tenant.Bytes(), index, key, key+".json", digest[:])
		exec(`insert into artifact_jobs (id, idempotency_key, tenant_id, episode_id, recording_id, transcript_id, chunk_id, artifact_kind, payload_schema_version, state, attempt_count, attempt_limit, error_code, terminal_at)
			values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 'transcription_chunk', 1, $7, 4, 4, nullif($8, ''), now())`,
			"redrive-"+chunk.String(), tenant.Bytes(), episode.Bytes(), f.recordingID.Bytes(), f.transcriptID.Bytes(), chunk.Bytes(), state, map[string]string{"dead_letter": "provider_rejected", "cancelled": "transcript_terminal_failure"}[state])
	}
	return f
}

func (f failedTranscript) states(t *testing.T) (transcript, source string, jobs map[string]int) {
	t.Helper()
	ctx := t.Context()
	if err := f.tx.QueryRow(ctx, `select t.status, s.status from transcriptions t join recording_transcription_sources s on s.recording_id = t.recording_id where t.id = $1`, f.transcriptID.Bytes()).Scan(&transcript, &source); err != nil {
		t.Fatal(err)
	}
	rows, err := f.tx.Query(ctx, `select state || ':' || attempt_count || '/' || attempt_limit from artifact_jobs where transcript_id = $1`, f.transcriptID.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	jobs = map[string]int{}
	for rows.Next() {
		var job string
		if err := rows.Scan(&job); err != nil {
			t.Fatal(err)
		}
		jobs[job]++
	}
	return transcript, source, jobs
}

func TestRedriveReopensAFailedTranscriptAndKeepsItsCompletedChunks(t *testing.T) {
	f := seedFailedTranscript(t)
	dry, err := redrive(t.Context(), f.tx, fakeStore(f.keys), f.transcriptID, false)
	if err != nil || dry.Outcome != "would_redrive" || len(dry.Chunks) != 2 {
		t.Fatalf("dry run = %+v, %v; want would_redrive over the 2 unfinished chunks", dry, err)
	}
	if transcript, _, _ := f.states(t); transcript != "terminal_failure" {
		t.Fatalf("dry run changed the Transcript to %s", transcript)
	}
	applied, err := redrive(t.Context(), f.tx, fakeStore(f.keys), f.transcriptID, true)
	if err != nil || applied.Outcome != "redriven" || applied.RevivedJobs != 2 || applied.SourceDeadline == "" {
		t.Fatalf("apply = %+v, %v; want 2 chunks redriven with a source deadline", applied, err)
	}
	transcript, source, jobs := f.states(t)
	if transcript != "transcribing" || source != "leased" || jobs["completed:4/4"] != 1 || jobs["retryable:4/8"] != 2 {
		t.Fatalf("after redrive: transcript %s, source %s, jobs %v; want transcribing, leased, 1 completed kept and 2 with four more attempts", transcript, source, jobs)
	}
	if again, err := redrive(t.Context(), f.tx, fakeStore(f.keys), f.transcriptID, true); err == nil || again.Outcome != "not_terminal_failure" {
		t.Fatalf("second redrive = %+v, %v; want it refused", again, err)
	}
}

func TestRedriveRefusesWhenChunkAudioIsGone(t *testing.T) {
	f := seedFailedTranscript(t)
	delete(f.keys, "chunk-cancelled.flac")
	result, err := redrive(t.Context(), f.tx, fakeStore(f.keys), f.transcriptID, true)
	if err == nil || result.Outcome != "missing_audio" {
		t.Fatalf("redrive without audio = %+v, %v; want missing_audio", result, err)
	}
	if transcript, source, _ := f.states(t); transcript != "terminal_failure" || source != "cleanup_pending" {
		t.Fatalf("a refused redrive changed state: transcript %s, source %s", transcript, source)
	}
}

// queueSourceCleanup queues the source's manifest and chunk deletions through the cleanup queue's own insert, due
// long ago so the queue's claim picks them first.
func (f failedTranscript) queueSourceCleanup(t *testing.T) {
	t.Helper()
	queries := sqlc.New(f.tx)
	for key, kind := range map[string]string{"manifest.json": "source_manifest", "chunk-cancelled.flac": "source_chunk"} {
		id, err := utilities.NewID()
		if err != nil {
			t.Fatal(err)
		}
		if _, err := queries.CreateTranscriptionCleanupJob(t.Context(), sqlc.CreateTranscriptionCleanupJobParams{
			ID: pgtype.UUID{Bytes: id.Bytes(), Valid: true}, TenantID: pgtype.UUID{Bytes: f.tenantID.Bytes(), Valid: true},
			RecordingID: pgtype.UUID{Bytes: f.recordingID.Bytes(), Valid: true}, ObjectKey: key, ObjectKind: kind,
			DueAt: pgtype.Timestamptz{Time: time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC), Valid: true},
		}); err != nil {
			t.Fatal(err)
		}
	}
}

func (f failedTranscript) sourceCleanupJobs(t *testing.T) int {
	t.Helper()
	var count int
	if err := f.tx.QueryRow(t.Context(), `select count(*) from transcription_cleanup_jobs where recording_id = $1`, f.recordingID.Bytes()).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

// Cleanup claims jobs without looking at the source, so a redrive that only re-leased the source left queued
// deletions free to remove the audio the revived chunks need. It now withdraws them in the same statement.
func TestRedriveWithdrawsQueuedSourceDeletions(t *testing.T) {
	f := seedFailedTranscript(t)
	f.queueSourceCleanup(t)
	result, err := redrive(t.Context(), f.tx, fakeStore(f.keys), f.transcriptID, true)
	if err != nil || result.Outcome != "redriven" || result.WithdrawnJobs != 2 {
		t.Fatalf("redrive with queued deletions = %+v, %v; want redriven with 2 withdrawn", result, err)
	}
	if left := f.sourceCleanupJobs(t); left != 0 {
		t.Fatalf("%d source deletions still queued after the redrive", left)
	}
}

// A claimed deletion may already hold a signed DELETE URL that nothing can revoke, so the redrive refuses.
func TestRedriveRefusesWhileASourceDeletionIsClaimed(t *testing.T) {
	f := seedFailedTranscript(t)
	f.queueSourceCleanup(t)
	now, leaseHash := time.Now(), sha256.Sum256([]byte("redrive-test-lease"))
	claimed, err := sqlc.New(f.tx).ClaimTranscriptionCleanupJob(t.Context(), sqlc.ClaimTranscriptionCleanupJobParams{
		LeaseTokenHash: leaseHash[:], LeaseOwner: pgtype.Text{String: "transcription-cleanup", Valid: true},
		LeaseExpiresAt: pgtype.Timestamptz{Time: now.Add(2 * time.Minute), Valid: true}, Now: pgtype.Timestamptz{Time: now, Valid: true},
	})
	if err != nil || claimed.RecordingID.Bytes != f.recordingID.Bytes() {
		t.Fatalf("claim = %v, %v; want one of this source's deletions", claimed.RecordingID, err)
	}
	result, err := redrive(t.Context(), f.tx, fakeStore(f.keys), f.transcriptID, true)
	if err == nil || result.Outcome != "source_cleanup_in_flight" {
		t.Fatalf("redrive during a claimed deletion = %+v, %v; want source_cleanup_in_flight", result, err)
	}
	if transcript, source, _ := f.states(t); transcript != "terminal_failure" || source != "cleanup_pending" || f.sourceCleanupJobs(t) != 2 {
		t.Fatalf("a refused redrive changed state: transcript %s, source %s", transcript, source)
	}
}

func TestRedriveRefusesWhenTheManifestIsGone(t *testing.T) {
	f := seedFailedTranscript(t)
	delete(f.keys, "manifest.json")
	if result, err := redrive(t.Context(), f.tx, fakeStore(f.keys), f.transcriptID, false); err == nil || result.Outcome != "missing_audio" || result.ManifestAudio != "missing" {
		t.Fatalf("redrive without the manifest = %+v, %v; want missing_audio", result, err)
	}
}

// Cleanup polling re-enqueues a dead-lettered source deletion on every visit. That used to refresh updated_at and
// read as a fresh claim, so the redrive refused for as long as polling went on. Once the claim's signed URL has
// expired, the redrive proceeds no matter how often the deletion is re-enqueued.
func TestRedriveProceedsPastAStaleDeadLetteredDeletionThatPollingReenqueues(t *testing.T) {
	f := seedFailedTranscript(t)
	f.queueSourceCleanup(t)
	if _, err := f.tx.Exec(t.Context(), `update transcription_cleanup_jobs set state = 'dead_letter', attempt_count = 4, updated_at = now() - interval '20 minutes'
		where recording_id = $1 and object_kind = 'source_chunk'`, f.recordingID.Bytes()); err != nil {
		t.Fatal(err)
	}
	f.queueSourceCleanup(t)
	var ageSeconds int64
	if err := f.tx.QueryRow(t.Context(), `select extract(epoch from now() - updated_at)::bigint from transcription_cleanup_jobs where recording_id = $1 and object_kind = 'source_chunk'`, f.recordingID.Bytes()).Scan(&ageSeconds); err != nil {
		t.Fatal(err)
	}
	if age := time.Duration(ageSeconds) * time.Second; age < 19*time.Minute {
		t.Fatalf("re-enqueueing the dead-lettered deletion moved its updated_at to %s ago", age)
	}
	result, err := redrive(t.Context(), f.tx, fakeStore(f.keys), f.transcriptID, true)
	if err != nil || result.Outcome != "redriven" || result.WithdrawnJobs != 2 {
		t.Fatalf("redrive past a stale dead-lettered deletion = %+v, %v; want redriven with 2 withdrawn", result, err)
	}
}
