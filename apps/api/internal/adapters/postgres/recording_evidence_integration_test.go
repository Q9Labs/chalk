package postgres_test

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/obs"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// The fault scenarios behind recording.not_ready and transcript.not_ready. Each case drives the production pipeline to one end, reads
// the Recording back through ReadRecordingEvidence (what `diagnose --live --recording` runs), adds the rows the obs kernel logged for
// the job, and compares the result with its fixture under observability/fixtures and the fixture's rows with its chain hand-off file.
// scripts/diagnose-call/proof/recording-cases.test.mjs judges every fixture with the rules. CHALK_CHAIN_WRITE=1 rewrites both; ids
// and times are pinned so they stay stable.

type evidenceRun struct {
	tx                     pgx.Tx
	recording, job, tenant utilities.ID
	description            string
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

// transcriptionJob adds the succeeded transcription job that prepared a failing Transcript's source.
func transcriptionJob(t *testing.T, f failingTranscript) evidenceRun {
	var recording, episode [16]byte
	if err := f.tx.QueryRow(t.Context(), `select recording_id, episode_id from transcriptions where id = $1`, f.transcript.Bytes()).Scan(&recording, &episode); err != nil {
		t.Fatal(err)
	}
	job, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, f.tx, `insert into recording_jobs (id, tenant_id, episode_id, recording_id, kind, idempotency_key, payload_schema_version,
		state, available_at, attempt_count, attempt_limit, fencing_generation, terminal_at)
		values ($1, $2, $3, $4, 'transcription', $5, 1, 'succeeded', now(), 1, 3, 1, now())`,
		job.Bytes(), f.tenant.Bytes(), episode, recording, "evidence-transcription-"+job.String())
	return evidenceRun{tx: f.tx, recording: utilities.IDFromBytes(recording), job: job}
}

func failedTranscript(t *testing.T, code, description string) evidenceRun {
	f := newFailingTranscript(t, "15 minutes")
	rollBackOnCleanup(t, f.tx)
	run := transcriptionJob(t, f)
	now := time.Now()
	if _, err := sqlc.New(f.tx).RetryArtifactJob(t.Context(), sqlc.RetryArtifactJobParams{
		Terminal: true, AvailableAt: pgtype.Timestamptz{Time: now, Valid: true}, ErrorCode: pgtype.Text{String: code, Valid: true},
		ErrorDetail: pgtype.Text{String: "dispatcher retry", Valid: true}, ID: pgtype.UUID{Bytes: f.jobs[0].Bytes(), Valid: true}, Attempt: 4,
		LeaseOwner: pgtype.Text{String: failingTranscriptOwner, Valid: true}, LeaseTokenHash: leaseTokenHash(), Now: pgtype.Timestamptz{Time: now, Valid: true},
	}); err != nil {
		t.Fatal(err)
	}
	run.description = description
	return run
}

func completedTranscript(t *testing.T) evidenceRun {
	f := newFailingTranscript(t, "15 minutes")
	rollBackOnCleanup(t, f.tx)
	run := transcriptionJob(t, f)
	execCleanupFixture(t, f.tx, `update transcriptions set status = 'complete', completed_at = now() where id = $1`, f.transcript.Bytes())
	run.description = "The transcription job prepared the source and the Transcript completed."
	return run
}

// sourceExpired lets a transcription job's source window close with the job in the given state, then runs lease recovery.
func sourceExpired(t *testing.T, state, description string) evidenceRun {
	tx, f := newAllocationCleanupFixtureWithMode(t, false, "capture", "automatic", true)
	rollBackOnCleanup(t, tx)
	execCleanupFixture(t, tx, `update recording_jobs set state = 'succeeded', lease_token = null, lease_owner = null, lease_expires_at = null, terminal_at = now() where id = $1`, f.jobID.Bytes())
	execCleanupFixture(t, tx, `update recording_pipelines set capture_completed_at = now() - interval '2 hours', capture_ready_at = now() - interval '2 hours' where recording_id = $1`, f.recordingID.Bytes())
	job, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, tx, `insert into recording_jobs (id, tenant_id, episode_id, recording_id, kind, idempotency_key, payload_schema_version,
		state, attempt_count, fencing_generation, lease_token, lease_owner, lease_expires_at, available_at, attempt_limit, created_at)
		select $1, tenant_id, episode_id, recording_id, 'transcription', $2, 1, `+state+`, now() - interval '2 hours', 3, now() - interval '2 hours'
		from recording_jobs where id = $3`, job.Bytes(), "evidence-transcription-"+job.String(), f.jobID.Bytes())
	if _, err := transactionalPipelineRepository(tx).RecoverExpired(t.Context()); err != nil {
		t.Fatal(err)
	}
	return evidenceRun{tx: tx, recording: f.recordingID, job: job, description: description}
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

// captureKernelRows sends the obs kernel's rows to a buffer, as JSON lines without slog's own time, level and message.
func captureKernelRows(t *testing.T) *bytes.Buffer {
	var logged bytes.Buffer
	handler := slog.NewJSONHandler(&logged, &slog.HandlerOptions{ReplaceAttr: func(groups []string, attr slog.Attr) slog.Attr {
		if len(groups) == 0 && (attr.Key == slog.TimeKey || attr.Key == slog.LevelKey || attr.Key == slog.MessageKey) {
			return slog.Attr{}
		}
		return attr
	}})
	obs.Configure(obs.Config{Module: "api", Env: "test", SourceID: "src-test", Logger: slog.New(handler)})
	t.Cleanup(func() { obs.Configure(obs.Config{Module: "api", Env: "test", SourceID: "src-test"}) })
	return &logged
}

func evidenceItem(t *testing.T, tx pgx.Tx, recording, job utilities.ID) postgres.RecordingEvidenceItem {
	var tenant [16]byte
	if err := tx.QueryRow(t.Context(), `select tenant_id from recordings where id = $1`, recording.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	evidence, err := postgres.ReadRecordingEvidence(t.Context(), tx, utilities.IDFromBytes(tenant), recording)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range evidence.Items {
		if item.Declaration.ID == job.String() {
			return item
		}
	}
	t.Fatalf("recording evidence has no item for job %s: %+v", job, evidence)
	return postgres.RecordingEvidenceItem{}
}

// evidenceFixture is a fixture file of observability/fixtures: the job's declaration and rows as diagnose reads them live, its
// Postgres rows and then the kernel rows naming it.
type evidenceFixture struct {
	Description string                           `json:"description"`
	AsofMs      int64                            `json:"asof_ms"`
	Chain       []string                         `json:"chain"`
	Declaration postgres.RecordingJobDeclaration `json:"declaration"`
	Rows        []map[string]any                 `json:"rows"`
}

func evidenceRows(t *testing.T, item postgres.RecordingEvidenceItem) []map[string]any {
	var rows []map[string]any
	if err := json.Unmarshal(item.Rows, &rows); err != nil {
		t.Fatal(err)
	}
	return rows
}

func readEvidenceFixture(t *testing.T, run evidenceRun, logged *bytes.Buffer) map[string]any {
	item := evidenceItem(t, run.tx, run.recording, run.job)
	rows := evidenceRows(t, item)
	decoder := json.NewDecoder(logged)
	for decoder.More() {
		var row map[string]any
		if err := decoder.Decode(&row); err != nil {
			t.Fatal(err)
		}
		if row["job_id"] == run.job.String() {
			rows = append(rows, row)
		}
	}
	return map[string]any{"description": run.description, "declaration": item.Declaration, "rows": rows}
}

var fixtureUUID = regexp.MustCompile(`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`)

const fixtureAnchorMs = 1795600000000

// pinFixture numbers each id in order of first use and puts every time at one anchor, so a rerun writes the same file. The rules
// read durations from row values, never from row times.
func pinFixture(t *testing.T, fixture map[string]any) evidenceFixture {
	raw, err := json.Marshal(fixture)
	if err != nil {
		t.Fatal(err)
	}
	ids := map[string]string{}
	raw = fixtureUUID.ReplaceAllFunc(raw, func(id []byte) []byte {
		if _, seen := ids[string(id)]; !seen {
			ids[string(id)] = "00000000-0000-4000-8000-" + leftPad(len(ids)+1)
		}
		return []byte(ids[string(id)])
	})
	var pinned evidenceFixture
	if err := json.Unmarshal(raw, &pinned); err != nil {
		t.Fatal(err)
	}
	pinned.AsofMs = fixtureAnchorMs + 60_000
	pinned.Declaration.Window.FromMs = fixtureAnchorMs
	if pinned.Declaration.Window.ToMs != nil {
		anchor := int64(fixtureAnchorMs)
		pinned.Declaration.Window.ToMs = &anchor
	}
	for _, row := range pinned.Rows {
		row["est_server_ms"] = float64(fixtureAnchorMs)
		delete(row, "schema_ver")
		if _, kernel := row["seq"]; kernel {
			row["seq"] = float64(1)
		}
	}
	return pinned
}

func leftPad(n int) string {
	digits := []byte("000000000000")
	for i := len(digits) - 1; n > 0; i-- {
		digits[i] = byte('0' + n%10)
		n /= 10
	}
	return string(digits)
}

// writeOrCompare compares parsed JSON, so the file's formatting (pnpm exec oxfmt) never matters.
func writeOrCompare(t *testing.T, path string, value any) {
	encoded, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if os.Getenv("CHALK_CHAIN_WRITE") == "1" {
		if err := os.WriteFile(path, append(encoded, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	committed, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%s: %v (run with CHALK_CHAIN_WRITE=1 to write it)", path, err)
	}
	var got, want any
	if err := json.Unmarshal(encoded, &got); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(committed, &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s is not what the pipeline produces now; rerun with CHALK_CHAIN_WRITE=1 if the change is intended. Produced:\n%s", path, encoded)
	}
}
