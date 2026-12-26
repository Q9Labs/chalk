package postgres_test

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
)

// Seven days after a class Sync deletes who came and went. A Recording finished after that reads it from its capture
// plans. While Sync still has the history, it alone counts.
func TestALateFinishKnowsWhoCameAfterSyncCleanedUp(t *testing.T) {
	call := newEndedBeforeReady(t)
	if _, err := call.lifecycle.PublishReady(t.Context(), call.ready); err != nil {
		t.Fatal(err)
	}
	call.save(t, "opus")
	call.plan(t, 1, 100*time.Millisecond, classmate(t, "Late", 2))

	if events := call.attendance(t); len(events) != 0 {
		t.Fatalf("Sync still has the history, but the Recording got its own: %+v", events)
	}
	call.syncCleansUp(t)
	if events := call.attendance(t); !slices.Equal(events, []string{"100ms Late joined"}) {
		t.Fatalf("the late joiner has no name in the Recording: %+v", events)
	}
}

// Each attempt numbers its plans from 1, so only the order of the attempts says who came first. The guest comes, leaves
// and comes back as a new person; the pupil a new attempt sees only in its second plan never left.
func TestALateFinishFollowsThePlansOfSeveralAttempts(t *testing.T) {
	call := newEndedBeforeReady(t)
	if _, err := call.lifecycle.PublishReady(t.Context(), call.ready); err != nil {
		t.Fatal(err)
	}
	call.save(t, "opus")
	pupil, guest, again := classmate(t, "Pupil", 2), classmate(t, "Guest", 3), classmate(t, "Guest again", 4)
	call.plan(t, 1, 100*time.Millisecond, pupil)
	call.plan(t, 2, 200*time.Millisecond, pupil, guest)
	call.nextAttempt(t)
	call.plan(t, 1, 300*time.Millisecond, guest)
	call.plan(t, 2, 400*time.Millisecond, pupil)
	call.nextAttempt(t)
	call.plan(t, 1, 500*time.Millisecond, pupil)
	call.plan(t, 2, 600*time.Millisecond, pupil, again)
	call.plan(t, 3, 700*time.Millisecond, again)
	call.syncCleansUp(t)

	want := []string{"100ms Pupil joined", "200ms Guest joined", "400ms Guest left", "600ms Guest again joined", "700ms Pupil left"}
	if events := call.attendance(t); !slices.Equal(events, want) {
		t.Fatalf("attendance = %v, want %v", events, want)
	}
}

func classmate(t *testing.T, name string, joined int64) captureplan.ParticipantSnapshot {
	t.Helper()
	return captureplan.ParticipantSnapshot{ID: newCaptureRetryID(t), Generation: 1, DisplayName: name, JoinOrdinal: joined, Lifecycle: captureplan.ParticipantActive}
}

// plan stores what the current attempt sees that long after the Recording began.
func (call *endedBeforeReady) plan(t *testing.T, revision captureplane.PlanRevision, at time.Duration, who ...captureplan.ParticipantSnapshot) {
	t.Helper()
	plan, err := captureplan.NewPlan(captureplan.PlanInput{
		Authority: captureplan.PlanAuthority{
			PlanHandle: captureplan.PlanHandle(newCaptureRetryID(t).String()), TenantID: call.TenantID, SpaceID: call.SpaceID, EpisodeID: call.EpisodeID,
			RecordingID: call.RecordingID, JobID: call.lease.JobID, AttemptCount: call.lease.AttemptCount, FencingGeneration: call.lease.FencingGeneration,
			CaptureEpoch: captureplane.CaptureEpoch(call.lease.CaptureEpoch), EnvelopeDigest: call.lease.EnvelopeDigest,
		},
		Revision: revision, LayoutProfile: captureplan.LayoutProfileComposite720PV1, ParticipantLimit: 10, InputBitrateBPS: 4_000_000,
		EffectiveDeadline: time.Now().Add(time.Hour), StopState: captureplan.StopStateRunning, Participants: who,
	})
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, call.tx, `insert into recording_capture_plans(plan_handle,revision,job_id,attempt_count,fencing_generation,capture_epoch,envelope_digest,tenant_id,space_id,episode_id,recording_id,
			episode_control_revision,provider_incarnation,provider_sequence,plan_schema_version,plan_bytes,plan_fingerprint,effective_deadline_at,created_at)
		select $2,$9,jobs.id,$3,$4,$10,$5,jobs.tenant_id,pipelines.space_id,jobs.episode_id,jobs.recording_id,0,0,0,'capture_plan.v1',$6,$7,now()+interval '1 hour',$8
		from recording_jobs jobs join recordings pipelines on pipelines.id=jobs.recording_id where jobs.recording_id=$1 and jobs.kind='capture'`,
		call.RecordingID.Bytes(), string(plan.Authority().PlanHandle), call.lease.AttemptCount, call.lease.FencingGeneration, call.lease.EnvelopeDigest,
		plan.CanonicalJSON(), plan.FingerprintBytes(), call.ready.ReadyAt.Add(at), int64(revision), call.lease.CaptureEpoch)
}

// nextAttempt is a recorder that takes the class over from the one before.
func (call *endedBeforeReady) nextAttempt(t *testing.T) {
	t.Helper()
	execCleanupFixture(t, call.tx, `insert into recording_job_attempt_authorities(job_id,attempt_count,fencing_generation,capture_epoch,claim_request_id,kind,lease_owner,lease_token,lease_expires_at,envelope_bytes,envelope_digest)
		select job_id,attempt_count+1,fencing_generation+1,capture_epoch+1,$3,kind,lease_owner,lease_token,lease_expires_at,envelope_bytes,envelope_digest
		from recording_job_attempt_authorities where job_id=$1 and attempt_count=$2`, call.lease.JobID.Bytes(), call.lease.AttemptCount, newCaptureRetryID(t).Bytes())
	call.lease.AttemptCount++
	call.lease.FencingGeneration++
	call.lease.CaptureEpoch++
	execCleanupFixture(t, call.tx, `update recording_jobs set attempt_count=$2,fencing_generation=$3 where id=$1`, call.lease.JobID.Bytes(), call.lease.AttemptCount, call.lease.FencingGeneration)
	execCleanupFixture(t, call.tx, `update recording_pipelines set capture_epoch=$2 where recording_id=$1`, call.RecordingID.Bytes(), call.lease.CaptureEpoch)
}

func (call *endedBeforeReady) syncCleansUp(t *testing.T) {
	t.Helper()
	digest := sha256.Sum256(nil)
	execCleanupFixture(t, call.tx, `update sync_episode_control set retention_cleaned_at=now(),retention_checkpoint_revision=0,retention_checkpoint_state_digest=$2,retention_checkpoint_event_count=0 where episode_id=$1`, call.EpisodeID.Bytes(), digest[:])
}

// attendance is who came and went after the Recording began, as its finish would read it now.
func (call *endedBeforeReady) attendance(t *testing.T) []string {
	t.Helper()
	source, err := postgres.NewRecordingPresentationCompletionSourceRepository(sqlc.New(call.tx)).LoadCompletionSource(t.Context(), recordingpresentation.CompletionAuthority{
		JobID: call.lease.JobID, AttemptCount: call.lease.AttemptCount, FencingGeneration: call.lease.FencingGeneration, CaptureEpoch: call.lease.CaptureEpoch,
		EnvelopeDigest: call.lease.EnvelopeDigest, LeaseToken: call.lease.LeaseToken, LeaseOwner: call.lease.LeaseOwner,
	})
	if err != nil {
		t.Fatal(err)
	}
	names := make(map[string]string)
	for _, fact := range source.CapturePlans {
		for _, person := range fact.Plan.Participants() {
			names[person.ID.String()] = person.DisplayName
		}
	}
	events := make([]string, 0, len(source.EpisodeControlTailEvents))
	for _, event := range source.EpisodeControlTailEvents {
		var person struct {
			ID string `json:"participant_id"`
		}
		if err := json.Unmarshal(event.Payload, &person); err != nil {
			t.Fatal(err)
		}
		events = append(events, fmt.Sprintf("%s %s %s", event.CreatedAt.Sub(call.ready.ReadyAt), names[person.ID], strings.TrimPrefix(event.Name, "participant_")))
	}
	return events
}
