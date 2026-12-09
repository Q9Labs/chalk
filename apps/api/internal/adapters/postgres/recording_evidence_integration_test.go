package postgres_test

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// The fault scenarios behind recording.not_ready and transcript.not_ready. Each case drives the production pipeline to one end, reads
// the Recording back through ReadRecordingEvidence (what `diagnose --live --recording` runs), adds the rows the obs kernel logged for
// the job, and compares the result with its fixture under observability/fixtures and the fixture's rows with its chain hand-off file.
// scripts/diagnose-call/proof/recording-cases.test.mjs judges every fixture with the rules. CHALK_CHAIN_WRITE=1 rewrites both; ids
// and times are pinned so they stay stable.

type evidenceRun struct {
	tx             pgx.Tx
	recording, job utilities.ID
	description    string
}

var evidenceCases = []struct {
	symptom, file string
	run           func(t *testing.T) evidenceRun
}{
	{"recording.not_ready", "healthy.json", completedCapture},
	{"recording.not_ready", "positive.json", func(t *testing.T) evidenceRun {
		return emptyCapture(t, &recordingpipeline.CaptureObservations{}, "The recorder saw no track, and the API failed the capture as empty after an earlier attempt failed with HTTP 502.")
	}},
	{"recording.not_ready", "media-lost.json", func(t *testing.T) evidenceRun {
		return emptyCapture(t, &recordingpipeline.CaptureObservations{Tracks: 2, Packets: 900}, "The recorder received 900 packets on 2 tracks, and the API failed the capture as empty.")
	}},
	{"recording.not_ready", "stopped-before-claim.json", stoppedBeforeClaim},
	{"recording.not_ready", "reservation-expired.json", reservationExpired},
	{"recording.not_ready", "render-failed.json", renderFailed},
	{"transcript.not_ready", "positive.json", func(t *testing.T) evidenceRun {
		return failedTranscript(t, "provider_rate_limited", "The dispatcher's last attempt on a chunk got HTTP 429, so the API dead-lettered it and failed the Transcript.")
	}},
	{"transcript.not_ready", "payment-required.json", func(t *testing.T) evidenceRun {
		return failedTranscript(t, "provider_payment_required", "The dispatcher's last attempt on a chunk got HTTP 402, so the API dead-lettered it and failed the Transcript.")
	}},
	{"transcript.not_ready", "provider-rejected.json", func(t *testing.T) evidenceRun {
		return failedTranscript(t, "provider_rejected", "The dispatcher's last attempt on a chunk got an HTTP 4xx stored as provider_rejected, so the API dead-lettered it and failed the Transcript.")
	}},
	{"transcript.not_ready", "source-expired.json", func(t *testing.T) evidenceRun {
		return sourceExpired(t, `'pending', 0, 0, null, null, null`, "The transcription source's window closed before any worker claimed the job, and nobody re-armed it.")
	}},
	{"transcript.not_ready", "source-expired-leased.json", func(t *testing.T) evidenceRun {
		return sourceExpired(t, `'leased', 1, 1, 'evidence-lease', 'evidence-worker', now() + interval '1 hour'`, "The transcription source's window closed while a worker held the job's first attempt, and nobody re-armed it.")
	}},
	{"transcript.not_ready", "healthy.json", completedTranscript},
}

func TestRecordingEvidenceFaults(t *testing.T) {
	for _, c := range evidenceCases {
		t.Run(c.symptom+"/"+c.file, func(t *testing.T) {
			logged := captureKernelRows(t)
			run := c.run(t)
			fixture := pinFixture(t, readEvidenceFixture(t, run, logged))
			dir := filepath.Join("observability", "fixtures", c.symptom)
			fixture.Chain = []string{filepath.ToSlash(filepath.Join(dir, "chain", c.file))}
			root := filepath.Join("..", "..", "..", "..", "..")
			writeOrCompare(t, filepath.Join(root, dir, "chain", c.file), fixture.Rows)
			writeOrCompare(t, filepath.Join(root, dir, c.file), fixture)
		})
	}
}

// A worker's error text can carry URLs and tokens; the reader keeps only short lowercase codes.
func TestRecordingEvidenceKeepsOnlyCodes(t *testing.T) {
	tx, f := newAllocationCleanupFixture(t, false, "render")
	rollBackOnCleanup(t, tx)
	holdCapacity(t, tx)
	if _, err := transactionalPipelineRepository(tx).Fail(t.Context(), recordingpipeline.FailureInput{
		LeaseInput: fixtureLease(f), AvailableAt: time.Now(), Terminal: true,
		ErrorCode: "render failed for alice@example.com: https://objects.example.test/a.mp4?X-Amz-Signature=deadbeef", ErrorDetail: "detail",
	}); err != nil {
		t.Fatal(err)
	}
	rows := evidenceRows(t, evidenceItem(t, tx, f.recordingID, f.jobID))
	for _, row := range rows {
		if code, ok := row["error_code"]; ok && code != "unrecognized" {
			t.Fatalf("%s carries error_code %q", row["name"], code)
		}
	}
	if len(rows) < 2 {
		t.Fatalf("want the job and its attempt failure, got %d rows", len(rows))
	}
}

func fixtureLease(f transcriptionAllocationCleanupFixture) recordingpipeline.LeaseInput {
	return recordingpipeline.LeaseInput{JobID: f.jobID, AttemptCount: 1, FencingGeneration: 1, LeaseToken: f.leaseToken, LeaseOwner: f.leaseOwner, CaptureEpoch: f.captureEpoch, EnvelopeDigest: f.digest}
}

func completedCapture(t *testing.T) evidenceRun {
	tx, f, lease := newStoppedCompletionFixture(t)
	rollBackOnCleanup(t, tx)
	execCleanupFixture(t, tx, insertGapBundle, f.recordingID.Bytes())
	lease.Observed = &recordingpipeline.CaptureObservations{Tracks: 2, Packets: 900}
	if _, err := postgres.NewRecordingPipelineRepository(sqlc.New(tx)).CompleteCapture(t.Context(), lease, f.recordingID); err != nil {
		t.Fatal(err)
	}
	return evidenceRun{tx: tx, recording: f.recordingID, job: f.jobID, description: "The recorder captured media and the capture job succeeded."}
}

func emptyCapture(t *testing.T, observed *recordingpipeline.CaptureObservations, description string) evidenceRun {
	tx, f, lease := newStoppedCompletionFixture(t)
	rollBackOnCleanup(t, tx)
	startEmptyCapture(t, tx, f.recordingID, `delete from recording_bundles where recording_id = $1`)
	lease.Observed = observed
	if _, err := transactionalPipelineRepository(tx).CompleteCapture(t.Context(), lease, f.recordingID); err != nil {
		t.Fatal(err)
	}
	return evidenceRun{tx: tx, recording: f.recordingID, job: f.jobID, description: description}
}

// unclaimedCapture gives a reserved Recording a capture job that no recorder has claimed. The fixture's own job is a leased
// render, because attempt authorities are append-only and a capture job is unique per Recording.
func unclaimedCapture(t *testing.T) (pgx.Tx, transcriptionAllocationCleanupFixture) {
	tx, f := newAllocationCleanupFixture(t, false, "render")
	rollBackOnCleanup(t, tx)
	capture, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, tx, `update recording_pipelines set state = 'reserved', capture_completed_at = null where recording_id = $1`, f.recordingID.Bytes())
	execCleanupFixture(t, tx, `insert into recording_jobs (id, tenant_id, episode_id, recording_id, kind, idempotency_key, payload_schema_version,
		state, available_at, attempt_count, attempt_limit, fencing_generation, created_at)
		select $1, tenant_id, episode_id, recording_id, 'capture', $2, 1, 'pending', now(), 0, 3, 0, now() - interval '150 seconds'
		from recording_jobs where id = $3`, capture.Bytes(), "evidence-capture-"+capture.String(), f.jobID.Bytes())
	f.jobID = capture
	return tx, f
}

func stoppedBeforeClaim(t *testing.T) evidenceRun {
	tx, f := unclaimedCapture(t)
	holdCapacity(t, tx)
	execCleanupFixture(t, tx, `update recording_pipelines set stop_operation_id = gen_random_uuid(), stop_requested_at = now() where recording_id = $1`, f.recordingID.Bytes())
	if _, err := transactionalPipelineRepository(tx).RecoverExpired(t.Context()); err != nil {
		t.Fatal(err)
	}
	return evidenceRun{tx: tx, recording: f.recordingID, job: f.jobID, description: "The Episode stopped the Recording 150 s after its capture job was created, and no recorder had claimed it."}
}

func reservationExpired(t *testing.T) evidenceRun {
	tx, f := unclaimedCapture(t)
	holdCapacity(t, tx)
	execCleanupFixture(t, tx, `update recording_reservations set starts_at = now() - interval '11 minutes' where recording_id = $1`, f.recordingID.Bytes())
	publishInRecordingEpisode(t, tx, f.recordingID)
	execCleanupFixture(t, tx, `update sync_publication_grant_reservations set completed_at = now() - interval '11 minutes', created_at = now() - interval '11 minutes'
		where (tenant_id, episode_id) = (select tenant_id, episode_id from recordings where id = $1)`, f.recordingID.Bytes())
	if _, err := transactionalPipelineRepository(tx).ExpireReservations(t.Context(), time.Now()); err != nil {
		t.Fatal(err)
	}
	return evidenceRun{tx: tx, recording: f.recordingID, job: f.jobID, description: "No recorder claimed the capture within 10 minutes of its reservation's start, so the reservation expired."}
}

func renderFailed(t *testing.T) evidenceRun {
	tx, f := newAllocationCleanupFixture(t, false, "render")
	rollBackOnCleanup(t, tx)
	holdCapacity(t, tx)
	if _, err := transactionalPipelineRepository(tx).Fail(t.Context(), recordingpipeline.FailureInput{
		LeaseInput: fixtureLease(f), AvailableAt: time.Now(), Terminal: true,
		ErrorCode: "render_source_preparation_failed", ErrorDetail: "stage=prepare_source outcome=failed",
	}); err != nil {
		t.Fatal(err)
	}
	return evidenceRun{tx: tx, recording: f.recordingID, job: f.jobID, description: "The render worker could not prepare the capture's source and failed the render job."}
}

// rollBackOnCleanup ends the fixture's transaction before its pool closes, even when a later seed step fails the test.
func rollBackOnCleanup(t *testing.T, tx pgx.Tx) {
	t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
}

// holdCapacity counts the fixture's reservation against recording capacity, which a terminal failure gives back.
func holdCapacity(t *testing.T, tx pgx.Tx) {
	execCleanupFixture(t, tx, `update recording_capacity set reserved_episodes = reserved_episodes + 1,
		reserved_participants = reserved_participants + 1, reserved_input_bitrate_bps = reserved_input_bitrate_bps + 1000 where id = 1`)
}
