package postgres_test

import (
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// Of the 33 Recordings that failed in the week to 22 December 2026, 29 were calls in which nobody had a microphone,
// camera or screen on. Those say so. A capture that had something to record and lost it stays a loss.
func TestAnEmptyCaptureSaysWhetherThereWasAnythingToRecord(t *testing.T) {
	const (
		join = `insert into participants (id, tenant_id, space_id, episode_id, capabilities, generation, status, role)
			select id, tenant_id, space_id, episode_id, '{publishAudio}', 1, 'active', 'collaborator' from recordings where id = $1`
		publish = `with published as (
				insert into sync_publication_grant_reservations (tenant_id, space_id, episode_id, reservation_id, operation_id, participant_id,
					participant_generation, source, status, expires_at, completed_at)
				select tenant_id, space_id, episode_id, gen_random_uuid(), 'microphone-publish-1', id, 1, 'microphone', 'confirmed', now() + interval '1 minute', now()
				from recordings where id = $1)
			insert into provider_operation_observations (tenant_id, episode_id, incarnation, sequence, publications, observation_fingerprint)
			select tenant_id, episode_id, 1, 1, jsonb_build_array(jsonb_build_object('participant_id', id, 'source', 'microphone',
				'enabled', true, 'publication_id', 'microphone-publication')), sha256('observation'::bytea) from recordings where id = $1`
		refused = `insert into sync_publication_grant_reservations (tenant_id, space_id, episode_id, reservation_id, operation_id, participant_id,
				participant_generation, source, status, failure_code, expires_at, completed_at)
			select tenant_id, space_id, episode_id, gen_random_uuid(), 'microphone-publish-1', id, 1, 'microphone', 'failed', 'provider_failed',
				now() + interval '1 minute', now() from recordings where id = $1`
		mute = `insert into sync_media_pauses (tenant_id, space_id, episode_id, participant_id, participant_generation, source, publication_id, created_at)
			select tenant_id, space_id, episode_id, id, 1, 'microphone', 'microphone-publication', now() + interval '2 seconds' from recordings where id = $1`
		muteLater = `insert into sync_media_pauses (tenant_id, space_id, episode_id, participant_id, participant_generation, source, publication_id, created_at)
			select tenant_id, space_id, episode_id, id, 1, 'microphone', 'microphone-publication', now() + interval '1 minute' from recordings where id = $1`
		planTrack = `insert into recording_capture_plans (plan_handle, revision, job_id, attempt_count, fencing_generation, capture_epoch, envelope_digest,
				tenant_id, space_id, episode_id, recording_id, episode_control_revision, provider_incarnation, provider_sequence, plan_schema_version,
				plan_bytes, plan_fingerprint, effective_deadline_at)
			select gen_random_uuid(), 1, authority.job_id, authority.attempt_count, authority.fencing_generation, authority.capture_epoch, authority.envelope_digest,
				recordings.tenant_id, recordings.space_id, recordings.episode_id, recordings.id, 1, 1, 1, 'capture_plan.v1',
				convert_to('{"tracks":[{"kind":"audio"}]}', 'UTF8'), sha256('plan'::bytea), now() + interval '1 hour'
			from recordings join recording_jobs jobs on jobs.recording_id = recordings.id and jobs.kind = 'capture'
			join recording_job_attempt_authorities authority on authority.job_id = jobs.id
			where recordings.id = $1 order by authority.attempt_count desc limit 1`
	)
	for _, scenario := range []struct {
		name       string
		statements []string
		want       string
	}{
		{name: "nobody published", want: "nothing_to_record"},
		{name: "the only microphone was muted on arrival", statements: []string{join, publish, mute}, want: "nothing_to_record"},
		{name: "a microphone was on", statements: []string{join, publish}, want: "capture_empty"},
		{name: "a microphone was on for a minute, then muted", statements: []string{join, publish, muteLater}, want: "capture_empty"},
		{name: "a microphone was refused when somebody turned it on", statements: []string{join, refused}, want: "capture_empty"},
		{name: "the recorder was given a microphone", statements: []string{join, publish, mute, planTrack}, want: "capture_empty"},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			ctx := t.Context()
			tx, f, lease := newStoppedCompletionFixture(t)
			defer tx.Rollback(ctx)
			withdrawPublications(t, tx, f.recordingID)
			startEmptyCapture(t, tx, f.recordingID, append([]string{`delete from recording_bundles where recording_id = $1`}, scenario.statements...)...)

			job, err := transactionalPipelineRepository(tx).CompleteCapture(ctx, lease, f.recordingID)
			if err != nil {
				t.Fatal(err)
			}
			if job.ErrorCode == nil || *job.ErrorCode != "capture_empty" {
				t.Fatalf("the job keeps what the recorder saw: %v", job.ErrorCode)
			}
			facts := readRecordingFacts(t, tx, f.recordingID)
			if facts.status != "failed" || facts.failureCode == nil || *facts.failureCode != scenario.want {
				t.Fatalf("recording says %+v, want failed as %s", facts, scenario.want)
			}
			wantMessage := "The recording capture did not complete."
			if scenario.want == "nothing_to_record" {
				wantMessage = "Nobody had a microphone, camera or screen on, so there was nothing to record."
			}
			if code, message := publicRecordingFailure(t, tx, f.recordingID); code != scenario.want || message != wantMessage {
				t.Fatalf("the API says %q %q, want %q %q", code, message, scenario.want, wantMessage)
			}
		})
	}
}

// A host can press Record before class, and a recorder that never claims it lets go after ten minutes. Everybody is still
// muted then, but the class has not started, so the answer waits for the call to end or the recording to be stopped.
func TestARecordingThatGaveUpDuringTheCallIsNotCalledEmpty(t *testing.T) {
	for episodeStatus, want := range map[string]string{"active": "capture_reservation_expired", "ending": "nothing_to_record"} {
		t.Run(episodeStatus, func(t *testing.T) {
			tx, f, _ := newStoppedCompletionFixture(t)
			defer tx.Rollback(t.Context())
			withdrawPublications(t, tx, f.recordingID)
			startEmptyCapture(t, tx, f.recordingID)
			execCleanupFixture(t, tx, `update episodes set status = $2 where id = (select episode_id from recordings where id = $1)`, f.recordingID.Bytes(), episodeStatus)
			execCleanupFixture(t, tx, `update recording_pipelines set state = 'reserved', stop_operation_id = null, stop_requested_at = null where recording_id = $1`, f.recordingID.Bytes())

			execCleanupFixture(t, tx, `update recording_pipelines set state = 'terminal_failure' where recording_id = $1`, f.recordingID.Bytes())

			if facts := readRecordingFacts(t, tx, f.recordingID); facts.status != "failed" || facts.failureCode == nil || *facts.failureCode != want {
				t.Fatalf("recording says %+v, want failed as %s", facts, want)
			}
		})
	}
}

func publicRecordingFailure(t *testing.T, tx pgx.Tx, recordingID utilities.ID) (code, message string) {
	t.Helper()
	var tenantID [16]byte
	if err := tx.QueryRow(t.Context(), `select tenant_id from recordings where id = $1`, recordingID.Bytes()).Scan(&tenantID); err != nil {
		t.Fatal(err)
	}
	states, err := sqlc.New(tx).ListRecordingDeferredArtifactStates(t.Context(), sqlc.ListRecordingDeferredArtifactStatesParams{
		TenantID: cleanupUUID(utilities.IDFromBytes(tenantID)), RecordingIds: []pgtype.UUID{cleanupUUID(recordingID)},
	})
	if err != nil || len(states) != 1 {
		t.Fatalf("read the public state: %d rows, %v", len(states), err)
	}
	return states[0].FailureCode, states[0].FailureMessage
}
