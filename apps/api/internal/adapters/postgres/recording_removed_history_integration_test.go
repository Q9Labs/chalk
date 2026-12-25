package postgres_test

import (
	"crypto/sha256"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
)

// Seven days after a class Sync deletes who came and went. A Recording finished after that reads it from its capture
// plans. While Sync still has the history, it alone counts.
func TestALateFinishKnowsWhoCameAfterSyncCleanedUp(t *testing.T) {
	ctx := t.Context()
	call := newEndedBeforeReady(t)
	if _, err := call.lifecycle.PublishReady(ctx, call.ready); err != nil {
		t.Fatal(err)
	}
	call.save(t, "opus")
	late := captureplan.ParticipantSnapshot{ID: newCaptureRetryID(t), Generation: 1, DisplayName: "Late", JoinOrdinal: 2, Lifecycle: captureplan.ParticipantActive}
	plan, err := captureplan.NewPlan(captureplan.PlanInput{
		Authority: captureplan.PlanAuthority{
			PlanHandle: captureplan.PlanHandle(newCaptureRetryID(t).String()), TenantID: call.TenantID, SpaceID: call.SpaceID, EpisodeID: call.EpisodeID,
			RecordingID: call.RecordingID, JobID: call.lease.JobID, AttemptCount: call.lease.AttemptCount, FencingGeneration: call.lease.FencingGeneration,
			CaptureEpoch: 1, EnvelopeDigest: call.lease.EnvelopeDigest,
		},
		Revision: 1, LayoutProfile: captureplan.LayoutProfileComposite720PV1, ParticipantLimit: 10, InputBitrateBPS: 4_000_000,
		EffectiveDeadline: time.Now().Add(time.Hour), StopState: captureplan.StopStateRunning, Participants: []captureplan.ParticipantSnapshot{late},
	})
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, call.tx, `insert into recording_capture_plans(plan_handle,revision,job_id,attempt_count,fencing_generation,capture_epoch,envelope_digest,tenant_id,space_id,episode_id,recording_id,
			episode_control_revision,provider_incarnation,provider_sequence,plan_schema_version,plan_bytes,plan_fingerprint,effective_deadline_at,created_at)
		select $2,1,jobs.id,$3,$4,1,$5,jobs.tenant_id,pipelines.space_id,jobs.episode_id,jobs.recording_id,0,0,0,'capture_plan.v1',$6,$7,now()+interval '1 hour',$8
		from recording_jobs jobs join recordings pipelines on pipelines.id=jobs.recording_id where jobs.recording_id=$1 and jobs.kind='capture'`,
		call.RecordingID.Bytes(), string(plan.Authority().PlanHandle), call.lease.AttemptCount, call.lease.FencingGeneration, call.lease.EnvelopeDigest,
		plan.CanonicalJSON(), plan.FingerprintBytes(), call.ready.ReadyAt.Add(100*time.Millisecond))

	load := func() []recordingpresentation.ControlEventFact {
		t.Helper()
		source, err := postgres.NewRecordingPresentationCompletionSourceRepository(sqlc.New(call.tx)).LoadCompletionSource(ctx, recordingpresentation.CompletionAuthority{
			JobID: call.lease.JobID, AttemptCount: call.lease.AttemptCount, FencingGeneration: call.lease.FencingGeneration, CaptureEpoch: call.lease.CaptureEpoch,
			EnvelopeDigest: call.lease.EnvelopeDigest, LeaseToken: call.lease.LeaseToken, LeaseOwner: call.lease.LeaseOwner,
		})
		if err != nil {
			t.Fatal(err)
		}
		return source.EpisodeControlTailEvents
	}
	if events := load(); len(events) != 0 {
		t.Fatalf("Sync still has the history, but the Recording got its own: %+v", events)
	}
	digest := sha256.Sum256(nil)
	execCleanupFixture(t, call.tx, `update sync_episode_control set retention_cleaned_at=now(),retention_checkpoint_revision=0,retention_checkpoint_state_digest=$2,retention_checkpoint_event_count=0 where episode_id=$1`, call.EpisodeID.Bytes(), digest[:])
	if events := load(); len(events) != 1 || events[0].Name != "participant_joined" {
		t.Fatalf("the late joiner has no name in the Recording: %+v", events)
	}
}
