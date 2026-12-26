package postgres_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/recordingrender"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// recordingSave is a leased job with uploaded files whose save has not run yet.
type recordingSave struct {
	fixture transcriptionAllocationCleanupFixture
	run     func(context.Context) error
}

// newRecordingSave commits its fixture, so the pool must be a disposable database.
func newRecordingSave(t *testing.T, pool *pgxpool.Pool, kind string) recordingSave {
	t.Helper()
	tx, fixture := newAllocationCleanupFixtureWithMode(t, false, kind, "automatic", true)
	defer func() { _ = tx.Rollback(context.Background()) }()
	recordingID := fixture.recordingID.Bytes()
	execCleanupFixture(t, tx, `insert into tenant_artifact_policies (tenant_id) select tenant_id from recordings where id = $1`, recordingID)
	// The fixture is a job that already saved, and these rows are append-only. Take that save away again.
	execCleanupFixture(t, tx, `set local session_replication_role = replica`)
	execCleanupFixture(t, tx, `delete from recording_transcription_preparation_commits where recording_id = $1`, recordingID)
	execCleanupFixture(t, tx, `delete from recording_transcription_sources where recording_id = $1`, recordingID)
	if kind == "render" {
		execCleanupFixture(t, tx, `update recording_render_object_allocations set purpose = 'recording_video', expected_content_type = 'video/mp4', object_content_type = 'video/mp4'
			where recording_id = $1 and purpose = 'transcription_audio' and state = 'committed'`, recordingID)
		execCleanupFixture(t, tx, `update recordings set status = 'processing' where id = $1`, recordingID)
		execCleanupFixture(t, tx, `update recording_pipelines set state = 'rendering' where recording_id = $1`, recordingID)
	}
	execCleanupFixture(t, tx, `set local session_replication_role = origin`)
	params := transcriptionAuthorityParams(t, tx, fixture)
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	authority := recordingrender.Authority{
		RenderInputHandle: utilities.IDFromBytes(params.RenderInputHandle.Bytes), TenantID: utilities.IDFromBytes(params.TenantID.Bytes),
		SpaceID: utilities.IDFromBytes(params.SpaceID.Bytes), EpisodeID: utilities.IDFromBytes(params.EpisodeID.Bytes),
		RecordingID: fixture.recordingID, JobID: fixture.jobID, AttemptCount: 1, FencingGeneration: 1, CaptureEpoch: fixture.captureEpoch,
		EnvelopeDigest: fixture.digest, KeyHandle: utilities.IDFromBytes(params.KeyHandle.Bytes), ObjectHandle: utilities.IDFromBytes(params.ObjectHandle.Bytes),
		LeaseToken: fixture.leaseToken, LeaseOwner: fixture.leaseOwner, LeaseExpiresAt: params.LeaseExpiresAt.Time,
	}
	repository := postgres.NewRecordingRenderRepositoryWithPool(pool, true)
	uploaded := func(purpose recordingrender.ObjectPurpose) recordingrender.CommitObjectReference {
		var id [16]byte
		if err := pool.QueryRow(t.Context(), `select id from recording_render_object_allocations where recording_id = $1 and purpose = $2 and state = 'committed'`, recordingID, string(purpose)).Scan(&id); err != nil {
			t.Fatal(err)
		}
		allocation, err := repository.GetObjectAllocation(t.Context(), authority, utilities.IDFromBytes(id))
		if err != nil {
			t.Fatal(err)
		}
		return recordingrender.CommitObjectReference{AllocationID: allocation.ID, Purpose: purpose, Object: allocation.Object, DurationMillis: allocation.ExpectedDurationMillis}
	}
	if kind == "render" {
		input := recordingrender.CommitInput{
			Authority: authority, CommitDigest: fixture.digest, PresentationSHA256: fixture.digest, DurationMillis: 1000,
			Video: uploaded(recordingrender.PurposeRecordingVideo), FFprobeFactsDigest: fixture.digest,
		}
		return recordingSave{fixture: fixture, run: func(ctx context.Context) error {
			_, err := repository.Commit(ctx, input, time.Now().UTC())
			return err
		}}
	}
	audio := uploaded(recordingrender.PurposeTranscriptionAudio)
	input := recordingrender.TranscriptionPreparationInput{
		Authority: authority, CommitDigest: fixture.digest, PresentationSHA256: fixture.digest, DurationMillis: 1000,
		TranscriptionSource: &recordingrender.TranscriptionSource{
			PresentationSHA256: fixture.digest, Manifest: uploaded(recordingrender.PurposeTranscriptionManifest),
			Chunks: []recordingrender.TranscriptionChunk{{
				ChunkID: audio.AllocationID, Generation: 1, EndMillis: 1000, SourceEndMillis: 1000,
				ParticipantRef: "participant-1", ParticipantGeneration: 1, DisplayNameSnapshot: "Student", TrackID: "track-1", TrackEpoch: "1",
				IdentityKind: "participant", TrackClass: "microphone", Object: audio,
			}},
		},
	}
	return recordingSave{fixture: fixture, run: func(ctx context.Context) error {
		_, err := repository.CommitTranscriptionPreparation(ctx, input, time.Now().UTC())
		return err
	}}
}

// runBehind starts the saves, waits until each has read its data and stands behind other's lock, then commits other.
func runBehind(t *testing.T, pool *pgxpool.Pool, other pgx.Tx, saves ...recordingSave) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	done := make(chan error, len(saves))
	for _, save := range saves {
		go func() { done <- save.run(ctx) }()
	}
	for waiting := 0; waiting < len(saves); time.Sleep(time.Millisecond) {
		if err := pool.QueryRow(ctx, `select count(*) from pg_stat_activity where $1::integer = any(pg_blocking_pids(pid))`, other.Conn().PgConn().PID()).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
	}
	if err := other.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	for range saves {
		if err := <-done; err != nil {
			t.Errorf("save: %v", err)
		}
	}
	for _, save := range saves {
		var state string
		var attempts, failures int
		if err := pool.QueryRow(ctx, `select state, attempt_count, (select count(*) from recording_job_attempt_failures where job_id = jobs.id)
			from recording_jobs jobs where id = $1`, save.fixture.jobID.Bytes()).Scan(&state, &attempts, &failures); err != nil {
			t.Fatal(err)
		}
		if state != "succeeded" || attempts != 1 || failures != 0 {
			t.Errorf("job state=%s attempts=%d failures=%d, want one attempt that succeeded", state, attempts, failures)
		}
	}
}

func TestRecordingSaveRunsAgainAfterItsRecordingChanged(t *testing.T) {
	pool := stoppedCompletionPool(t)
	for _, kind := range []string{"transcription", "render"} {
		t.Run(kind, func(t *testing.T) {
			save := newRecordingSave(t, pool, kind)
			other, err := pool.Begin(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = other.Rollback(context.Background()) }()
			execCleanupFixture(t, other, `update recordings set updated_at = now() where id = $1`, save.fixture.recordingID.Bytes())
			runBehind(t, pool, other, save)
		})
	}
}

// Serializable compares what two transactions read and wrote by index page, so the saves of two unrelated classes clash.
func TestRecordingSavesOfTwoClassesAtOnceBothSucceed(t *testing.T) {
	pool := stoppedCompletionPool(t)
	for _, kinds := range [][2]string{{"transcription", "transcription"}, {"transcription", "render"}, {"render", "render"}} {
		t.Run(kinds[0]+" and "+kinds[1], func(t *testing.T) {
			first, second := newRecordingSave(t, pool, kinds[0]), newRecordingSave(t, pool, kinds[1])
			other, err := pool.Begin(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = other.Rollback(context.Background()) }()
			execCleanupFixture(t, other, `select id from recording_jobs where id in ($1, $2) for update`, first.fixture.jobID.Bytes(), second.fixture.jobID.Bytes())
			runBehind(t, pool, other, first, second)
			var transcriptJobs int
			if err := pool.QueryRow(t.Context(), `select count(*) from artifact_jobs where recording_id = $1`, first.fixture.recordingID.Bytes()).Scan(&transcriptJobs); err != nil {
				t.Fatal(err)
			}
			if kinds[0] == "transcription" && transcriptJobs != 1 {
				t.Errorf("transcript jobs=%d, want 1", transcriptJobs)
			}
		})
	}
}
