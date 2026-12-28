package postgres_test

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

var sourceJobKinds = []recordingpipeline.JobKind{recordingpipeline.JobKindTranscription, recordingpipeline.JobKindRender}

// claimSource takes the next render or transcription and wants it to be this call's.
func (c *recordedCall) claimSource(t *testing.T, kind recordingpipeline.JobKind) recordingpipeline.Job {
	t.Helper()
	claim, err := c.repository.Claim(t.Context(), recordingpipeline.ClaimInput{
		ClaimRequestID: newCaptureRetryID(t), Kind: kind, Owner: "worker", LeaseToken: "token", LeaseFor: time.Minute,
	})
	if err != nil || claim.RecordingID != c.RecordingID {
		t.Fatalf("claim the %s: got recording %s, want %s, err=%v", kind, claim.RecordingID, c.RecordingID, err)
	}
	return claim
}

func (c *recordedCall) prioritizeSourceJobs(t *testing.T, priority int) {
	t.Helper()
	execCleanupFixture(t, c.tx, `update recording_jobs set priority=$2 where recording_id=$1 and kind<>'capture'`, c.RecordingID.Bytes(), priority)
}

func TestACaptureSettlesOnTheNewestEpochThatHoldsMedia(t *testing.T) {
	tx, repository, identity := newCaptureRetryFixture(t)
	call := newRecordedCall(t, tx, repository, identity)
	execCleanupFixture(t, tx, `update tenants set recording_render_mode='automatic' where id=$1`, call.TenantID.Bytes())
	call.record(t)
	for range 3 {
		call.failAttempt(t)
		call.attempt(t)
	}
	call.finish(t)

	var pipelineEpoch, presentationEpoch int64
	if err := tx.QueryRow(t.Context(), `select pipelines.capture_epoch, presentations.capture_epoch from recording_pipelines pipelines
		join recording_presentations presentations using (recording_id) where recording_id=$1`, call.RecordingID.Bytes()).Scan(&pipelineEpoch, &presentationEpoch); err != nil {
		t.Fatal(err)
	}
	if pipelineEpoch != 1 || presentationEpoch != 1 {
		t.Errorf("the pipeline is on epoch %d and the presentation on %d, want 1: only the first of four attempts saved media", pipelineEpoch, presentationEpoch)
	}
	call.prioritizeSourceJobs(t, 1000)
	for _, kind := range sourceJobKinds {
		if claim := call.claimSource(t, kind); claim.CaptureEpoch != 1 {
			t.Errorf("the %s reads epoch %d, want 1", kind, claim.CaptureEpoch)
		}
	}
}

// One recording that cannot be opened stood in front of every other: each claim picked its job, found no key and gave up.
func TestAJobWithoutItsKeyOrPresentationHoldsUpNobody(t *testing.T) {
	for missing, remove := range map[string]string{
		"key":          `delete from recording_data_keys where recording_id=$1`,
		"presentation": `delete from recording_presentations where recording_id=$1`,
	} {
		t.Run(missing, func(t *testing.T) {
			var logs bytes.Buffer
			previous := slog.Default()
			slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
			t.Cleanup(func() { slog.SetDefault(previous) })

			tx, repository, identity := newCaptureRetryFixture(t)
			blocked := newRecordedCall(t, tx, repository, identity)
			repository, identity = newCaptureRetryRecording(t, tx)
			healthy := newRecordedCall(t, tx, repository, identity)
			for priority, call := range map[int]*recordedCall{1001: blocked, 1000: healthy} {
				execCleanupFixture(t, tx, `update tenants set recording_render_mode='automatic' where id=$1`, call.TenantID.Bytes())
				call.record(t)
				call.finish(t)
				call.prioritizeSourceJobs(t, priority)
			}
			// Both tables refuse a delete, so switch their triggers off for it.
			execCleanupFixture(t, tx, `set local session_replication_role = replica`)
			execCleanupFixture(t, tx, remove, blocked.RecordingID.Bytes())
			execCleanupFixture(t, tx, `set local session_replication_role = origin`)

			for _, kind := range sourceJobKinds {
				healthy.claimSource(t, kind)
			}
			var waiting int
			if err := tx.QueryRow(t.Context(), `select count(*) from recording_jobs where recording_id=$1 and state='pending' and attempt_count=0`, blocked.RecordingID.Bytes()).Scan(&waiting); err != nil || waiting != 2 {
				t.Errorf("%d of the 2 jobs without a %s still wait untouched, err=%v", waiting, missing, err)
			}

			for range 2 {
				if _, err := healthy.repository.RecoverExpired(t.Context()); err != nil {
					t.Fatal(err)
				}
			}
			reports := map[string]int{}
			for _, line := range bytes.Split(bytes.TrimSpace(logs.Bytes()), []byte("\n")) {
				var entry struct {
					Event           string `json:"event"`
					RecordingID     string `json:"recording_id"`
					Kind            string `json:"kind"`
					HasKey          bool   `json:"has_key"`
					HasPresentation bool   `json:"has_presentation"`
				}
				if err := json.Unmarshal(line, &entry); err != nil {
					t.Fatalf("log line %q: %v", line, err)
				}
				if entry.Event != "recording.job_passed_over" || entry.RecordingID != blocked.RecordingID.String() {
					continue
				}
				reports[entry.Kind]++
				if entry.HasKey == (missing == "key") || entry.HasPresentation == (missing == "presentation") {
					t.Errorf("the report names the wrong gap: %+v", entry)
				}
			}
			if len(reports) != 2 || reports["transcription"] != 1 || reports["render"] != 1 {
				t.Errorf("two maintenance rounds reported %v, want each job once", reports)
			}
		})
	}
}
