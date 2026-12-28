package postgres_test

import (
	"errors"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// A class that ended, not a host who pressed stop, is what most lost recordings have. Seven days later Sync also deletes
// what it knew about the class. The pieces are kept for longer, so both can still be saved.
func TestCompletionRecoveryAcceptsAClassThatEnded(t *testing.T) {
	for _, scenario := range []struct {
		name string
		lose func(*captureBudget, *testing.T)
	}{
		{name: "class end was the stop and three tries failed", lose: func(b *captureBudget, t *testing.T) { b.loseToFailedCompletions(t) }},
		{name: "nothing tried to finish it and Sync has cleaned up", lose: func(b *captureBudget, t *testing.T) {
			b.loseToTheAttemptLimit(t, "opus")
			b.endEpisode(t)
			b.cleanUpSync(t)
		}},
		{name: "three tries failed and Sync has cleaned up", lose: func(b *captureBudget, t *testing.T) {
			b.loseToFailedCompletions(t)
			b.cleanUpSync(t)
		}},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			b := newCaptureBudget(t)
			scenario.lose(b, t)
			before := b.recoveryState(t)
			if err := b.checkRecovery(t); err != nil {
				t.Fatalf("the dry run refused a class that ended: %v", err)
			}
			if after := b.recoveryState(t); after != before {
				t.Fatalf("the dry run changed something: %s, before %s", after, before)
			}
			if err := b.requestRecovery(t); err != nil {
				t.Fatalf("recovery refused a class that ended: %v", err)
			}
			b.finish(t, 1)
			if recording, _, _ := b.states(t); recording == "failed" {
				t.Fatal("the saved recording still reads failed")
			}
			if err := b.requestRecovery(t); !errors.Is(err, recordingpipeline.ErrCompletionRecoveryAlreadyRequested) {
				t.Fatalf("a recording may be recovered once: %v", err)
			}
		})
	}
}

// A host can stop the recording and go on with the class. The recorder's confirmation is then the only proof of the stop.
func TestCompletionRecoveryStillAcceptsAConfirmedStopInARunningClass(t *testing.T) {
	b := newCaptureBudget(t)
	b.loseToFailedCompletions(t)
	execCleanupFixture(t, b.tx, `update episodes set status='active', ended_at=null where id=(select episode_id from recordings where id=$1)`, b.f.recordingID.Bytes())
	b.confirmStop(t)
	if err := b.requestRecovery(t); err != nil {
		t.Fatalf("recovery refused a confirmed stop: %v", err)
	}
}

// Every refusal names its rule, in the dry run and in the real one, and leaves the recording as it was.
func TestCompletionRecoveryNamesTheRuleThatRefuses(t *testing.T) {
	const recording = ` where recording_id=$1`
	for _, scenario := range []struct {
		rule   string
		change string
	}{
		{rule: "class_still_running", change: `update recording_pipelines set stop_requested_at=null, stop_operation_id=null` + recording},
		{rule: "class_still_running", change: `with gone as (delete from sync_recordings` + recording + `) update episodes set status='active', ended_at=null where id=(select episode_id from recordings where id=$1)`},
		{rule: "stop_not_confirmed", change: `update episodes set status='active', ended_at=null where id=(select episode_id from recordings where id=$1)`},
		{rule: "stop_not_confirmed", change: `update sync_recordings set status='stopping', completed_at=null` + recording},
		{rule: "capture_not_given_up", change: `update recording_jobs set state='pending', terminal_at=null` + recording + ` and kind='capture'`},
		{rule: "capture_not_given_up", change: `update recording_jobs set state='leased', terminal_at=null, lease_owner='recorder', lease_token='token', lease_expires_at=now()+interval '1 minute'` + recording + ` and kind='capture'`},
		{rule: "already_finished", change: `update recording_pipelines set capture_completed_at=now()` + recording},
		{rule: "never_started_recording", change: `update recording_pipelines set capture_ready_at=null` + recording},
		{rule: "source_expired", change: `update recording_jobs set terminal_at=now()-interval '31 days'` + recording + ` and kind='capture'`},
		{rule: "automatic_attempts_unused", change: `update recording_job_attempt_authorities set envelope_bytes='{}' where job_id=(select id from recording_jobs` + recording + ` and kind='capture') and attempt_count=2`},
		{rule: "not_finishable", change: `delete from recording_data_keys` + recording},
	} {
		t.Run(scenario.rule, func(t *testing.T) {
			b := newCaptureBudget(t)
			b.loseToFailedCompletions(t)
			execCleanupFixture(t, b.tx, `set local session_replication_role=replica`)
			execCleanupFixture(t, b.tx, scenario.change, b.f.recordingID.Bytes())
			execCleanupFixture(t, b.tx, `set local session_replication_role=origin`)
			before := b.recoveryState(t)
			for name, err := range map[string]error{"dry run": b.checkRecovery(t), "request": b.requestRecovery(t)} {
				var refused recordingpipeline.CompletionRecoveryRefusedError
				if !errors.As(err, &refused) || refused.Rule != scenario.rule || !errors.Is(err, recordingpipeline.ErrCompletionRecoveryUnavailable) {
					t.Errorf("%s: %v, want rule %s", name, err, scenario.rule)
				}
			}
			if after := b.recoveryState(t); after != before {
				t.Fatalf("a refusal changed something: %s, before %s", after, before)
			}
		})
	}
}

func (b *captureBudget) checkRecovery(t *testing.T) error {
	t.Helper()
	return b.repository.CheckCompletionRecovery(t.Context(), b.tenantID(t), b.f.recordingID, budgetObjects{digest: b.f.digest})
}

// recoveryState is everything a recovery writes.
func (b *captureBudget) recoveryState(t *testing.T) string {
	t.Helper()
	var state string
	if err := b.tx.QueryRow(t.Context(), `select jsonb_build_array(to_jsonb(jobs), to_jsonb(pipelines), (select count(*) from recording_completion_recoveries where job_id=jobs.id))::text
		from recording_jobs jobs join recording_pipelines pipelines on pipelines.recording_id=jobs.recording_id where jobs.id=$1`, b.f.jobID.Bytes()).Scan(&state); err != nil {
		t.Fatal(err)
	}
	return state
}

// loseToFailedCompletions ends the class while its recorder is gone, and then every try to finish it fails.
func (b *captureBudget) loseToFailedCompletions(t *testing.T) {
	t.Helper()
	b.store(t, "opus")
	endings["reported failure"](t, b)
	b.endClass(t)
	b.endEpisode(t)
	for range 3 {
		if claimed, err := b.claim(t); err != nil || !claimed.CompletionOnly {
			t.Fatalf("claim=%+v err=%v", claimed, err)
		}
		endings["reported failure"](t, b)
	}
}

// endEpisode writes what the end of a class leaves behind. Nobody pressed stop, so there is no capture-stopped operation.
func (b *captureBudget) endEpisode(t *testing.T) {
	t.Helper()
	execCleanupFixture(t, b.tx, `insert into sync_external_operations(tenant_id,space_id,episode_id,external_operation_id,request_key,request_fingerprint,operation_name,payload,status,completed_at)
		select recordings.tenant_id,recordings.space_id,recordings.episode_id,pipelines.stop_operation_id,'class-end-'||recordings.id::text,$2,'tenant_end_episode','{}','applied',now()
		from recordings join recording_pipelines pipelines on pipelines.recording_id=recordings.id where recordings.id=$1`, b.f.recordingID.Bytes(), b.f.digest)
	execCleanupFixture(t, b.tx, `update episodes set status='ended', ended_at=now() where id=(select episode_id from recordings where id=$1)`, b.f.recordingID.Bytes())
}

// confirmStop turns the stop into the one a host asks for, which the recorder has confirmed.
func (b *captureBudget) confirmStop(t *testing.T) {
	t.Helper()
	insert := `insert into sync_external_operations(tenant_id,space_id,episode_id,external_operation_id,request_key,request_fingerprint,operation_name,recording_id,payload,status,completed_at)
		select recordings.tenant_id,recordings.space_id,recordings.episode_id,gen_random_uuid(),$3::text||recordings.id::text,$2,$3::text,recordings.id,
			jsonb_build_object('stopOperationId',(select external_operation_id from sync_external_operations where recording_id=$1 and operation_name='stop_recording'),'captureEpoch',pipelines.capture_epoch),'applied',now()
		from recordings join recording_pipelines pipelines on pipelines.recording_id=recordings.id where recordings.id=$1`
	execCleanupFixture(t, b.tx, insert, b.f.recordingID.Bytes(), b.f.digest, "stop_recording")
	execCleanupFixture(t, b.tx, `update sync_recordings set stop_external_operation_id=(select external_operation_id from sync_external_operations where recording_id=$1 and operation_name='stop_recording') where recording_id=$1`, b.f.recordingID.Bytes())
	execCleanupFixture(t, b.tx, insert, b.f.recordingID.Bytes(), b.f.digest, "recording_capture_stopped")
}

// cleanUpSync deletes the rows that Sync's retention deletes seven days after the class.
func (b *captureBudget) cleanUpSync(t *testing.T) {
	t.Helper()
	execCleanupFixture(t, b.tx, `delete from sync_recordings where recording_id=$1`, b.f.recordingID.Bytes())
	execCleanupFixture(t, b.tx, `delete from sync_external_operations where episode_id=(select episode_id from recordings where id=$1)`, b.f.recordingID.Bytes())
}

func (b *captureBudget) tenantID(t *testing.T) utilities.ID {
	t.Helper()
	var tenantID pgtype.UUID
	if err := b.tx.QueryRow(t.Context(), `select tenant_id from recordings where id=$1`, b.f.recordingID.Bytes()).Scan(&tenantID); err != nil {
		t.Fatal(err)
	}
	return utilities.IDFromBytes(tenantID.Bytes)
}
