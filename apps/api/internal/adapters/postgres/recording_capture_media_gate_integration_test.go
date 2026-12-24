package postgres_test

import (
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// publishInRecordingEpisode gives the Recording's Episode a Participant whose microphone the media plane confirmed,
// which is what lets its capture claim a recorder slot.
func publishInRecordingEpisode(t *testing.T, tx pgx.Tx, recordingID utilities.ID) {
	t.Helper()
	participant, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, tx, `insert into participants(id, tenant_id, space_id, episode_id, generation, status, role, capabilities, joined_at)
		select $2, tenant_id, space_id, episode_id, 1, 'active', 'collaborator', '{publishAudio,subscribe}', now()
		from recordings where id = $1`, recordingID.Bytes(), participant.Bytes())
	execCleanupFixture(t, tx, `insert into sync_episode_control(tenant_id, space_id, episode_id, folded_state, state_schema_version, state_digest, snapshot_bytes)
		select tenant_id, space_id, episode_id, '{}'::jsonb, 1, sha256(episode_id::text::bytea), 2 from recordings where id = $1
		on conflict do nothing`, recordingID.Bytes())
	execCleanupFixture(t, tx, `insert into sync_publication_grant_reservations(tenant_id, space_id, episode_id, reservation_id, operation_id,
			participant_id, participant_generation, source, status, expires_at, completed_at, control_revision)
		select tenant_id, space_id, episode_id, gen_random_uuid(), 'grant_' || replace(gen_random_uuid()::text, '-', ''),
			$2, 1, 'microphone', 'confirmed', now() + interval '5 minutes', now(), nextval('sync_source_control_revisions')
		from recordings where id = $1`, recordingID.Bytes(), participant.Bytes())
}

// withdrawPublications leaves the Recording's Episode as anonymous public Spaces leave theirs (#1910): a Participant
// joined, but nobody ever published media.
func withdrawPublications(t *testing.T, tx pgx.Tx, recordingID utilities.ID) {
	t.Helper()
	execCleanupFixture(t, tx, `delete from sync_publication_grant_reservations
		where (tenant_id, episode_id) = (select tenant_id, episode_id from recordings where id = $1)`, recordingID.Bytes())
}

// freshCapture makes the scenario's capture a job no attempt has run yet, as Sync creates it when an automatic
// recording starts with the call.
func freshCapture(t *testing.T, s colocatedScenario) {
	t.Helper()
	execCleanupFixture(t, s.tx, `update recording_jobs set attempt_count = 0 where id = $1`, s.fixture.jobID.Bytes())
	setRecordingMode(t, s.tx, s.fixture.recordingID, "automatic")
}

func setRecordingMode(t *testing.T, tx pgx.Tx, recordingID utilities.ID, mode string) {
	t.Helper()
	// Episode snapshots are immutable once written, so the fixture sets the mode with triggers off, as setBinding does.
	execCleanupFixture(t, tx, `set local session_replication_role = replica`)
	execCleanupFixture(t, tx, `update episodes set config_snapshot = config_snapshot || jsonb_build_object('artifact_policy',
			coalesce(config_snapshot->'artifact_policy', '{}') || jsonb_build_object('recording',
				coalesce(config_snapshot->'artifact_policy'->'recording', '{}') || jsonb_build_object('mode', $2::text)))
		where id = (select episode_id from recordings where id = $1)`, recordingID.Bytes(), mode)
	execCleanupFixture(t, tx, `set local session_replication_role = origin`)
}

func fleetClaim(t *testing.T, s colocatedScenario) (sqlc.ClaimRecordingJobRow, error) {
	t.Helper()
	return s.claim(t, fleetTestWorker, colocatedTestGrace)
}

func captureHeldSlots(t *testing.T, s colocatedScenario) int {
	t.Helper()
	var held int
	if err := s.tx.QueryRow(t.Context(), `select count(*) from recording_jobs where id = $1 and kind = 'capture' and state = 'leased'`,
		s.fixture.jobID.Bytes()).Scan(&held); err != nil {
		t.Fatal(err)
	}
	return held
}

// 9 Dec 2026: 94 automatic Recordings in never-connected public Spaces each held a capture slot for their 150 s linger,
// which kept the 2-slot pool full and failed the production Recording proof.
func TestCaptureWaitsForAPublicationBeforeTakingASlot(t *testing.T) {
	s := newColocatedScenario(t)
	s.setBinding(t, `update episodes set config_snapshot = config_snapshot - 'media_plane_binding' where id = (select episode_id from recordings where id = $1)`, s.fixture.recordingID.Bytes())
	withdrawPublications(t, s.tx, s.fixture.recordingID)
	freshCapture(t, s)

	if _, err := fleetClaim(t, s); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("a joined but never-connected call claimed its capture: %v", err)
	}
	if held := captureHeldSlots(t, s); held != 0 {
		t.Fatalf("a never-connected call holds %d capture slots", held)
	}

	publishInRecordingEpisode(t, s.tx, s.fixture.recordingID)
	claimed, err := fleetClaim(t, s)
	if err != nil {
		t.Fatalf("a call whose microphone the media plane confirmed did not get its slot: %v", err)
	}
	if claimed.ID.Bytes != s.fixture.jobID.Bytes() {
		t.Fatalf("claimed job %x, want the call's capture %x", claimed.ID.Bytes, s.fixture.jobID.Bytes())
	}
}

func TestCaptureStoppedBeforeAnyPublicationNeverHoldsASlot(t *testing.T) {
	s := newColocatedScenario(t)
	s.setBinding(t, `update episodes set config_snapshot = config_snapshot - 'media_plane_binding' where id = (select episode_id from recordings where id = $1)`, s.fixture.recordingID.Bytes())
	withdrawPublications(t, s.tx, s.fixture.recordingID)
	freshCapture(t, s)
	holdCapacity(t, s.tx)
	execCleanupFixture(t, s.tx, `update recording_pipelines set stop_operation_id = gen_random_uuid(), stop_requested_at = now() where recording_id = $1`, s.fixture.recordingID.Bytes())

	if _, err := fleetClaim(t, s); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("a call that ended before anyone published claimed its capture: %v", err)
	}
	if _, err := transactionalPipelineRepository(s.tx).RecoverExpired(t.Context()); err != nil {
		t.Fatal(err)
	}
	var state string
	if err := s.tx.QueryRow(t.Context(), `select state from recording_jobs where id = $1`, s.fixture.jobID.Bytes()).Scan(&state); err != nil {
		t.Fatal(err)
	}
	if state == "pending" || state == "leased" {
		t.Fatalf("the stopped capture is still %s; it would wait for, or hold, a slot", state)
	}
}

func TestReservationWaitsForARecorderWhileTheCallIsLive(t *testing.T) {
	cases := []struct {
		name        string
		published   string // when the first publication was confirmed, or "" for none
		episode     string // the Episode's status
		wantExpired bool
		ended       bool // the reservation's own end has passed
	}{
		{name: "live call nobody has published in yet keeps its reservation", episode: "active"},
		{name: "call that ended without media gives the reservation back", episode: "ended", wantExpired: true},
		{name: "live call whose media no recorder took for 25 minutes keeps waiting", published: "25 minutes", episode: "active"},
		{name: "call that ended while it waited gives the reservation back", published: "25 minutes", episode: "ended", wantExpired: true},
		{name: "call whose end is not settled, and could still fail, keeps waiting", published: "25 minutes", episode: "ending"},
		{name: "live call with no media past the reservation's end gives it back", episode: "active", ended: true, wantExpired: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tx, f := unclaimedCapture(t)
			holdCapacity(t, tx)
			setRecordingMode(t, tx, f.recordingID, "automatic")
			withdrawPublications(t, tx, f.recordingID)
			execCleanupFixture(t, tx, `update recording_reservations set state = 'reserved', starts_at = now() - interval '30 minutes' where recording_id = $1`, f.recordingID.Bytes())
			if tc.ended {
				execCleanupFixture(t, tx, `update recording_reservations set ends_at = now() - interval '1 minute' where recording_id = $1`, f.recordingID.Bytes())
			}
			execCleanupFixture(t, tx, `update episodes set status = $2, ended_at = case when $2 = 'ended' then now() end
				where id = (select episode_id from recordings where id = $1)`, f.recordingID.Bytes(), tc.episode)
			if tc.published != "" {
				publishInRecordingEpisode(t, tx, f.recordingID)
				execCleanupFixture(t, tx, `update sync_publication_grant_reservations set completed_at = now() - $2::interval, created_at = now() - $2::interval - interval '1 second'
					where (tenant_id, episode_id) = (select tenant_id, episode_id from recordings where id = $1)`, f.recordingID.Bytes(), tc.published)
			}
			expired, err := transactionalPipelineRepository(tx).ExpireReservations(t.Context(), time.Now())
			if err != nil {
				t.Fatal(err)
			}
			got := false
			for _, reservation := range expired {
				if reservation.RecordingID == f.recordingID {
					got = true
				}
			}
			if got != tc.wantExpired {
				t.Fatalf("expired = %v, want %v", got, tc.wantExpired)
			}
		})
	}
}

func TestCaptureRetryKeepsItsSlotAfterPublicationsEnd(t *testing.T) {
	s := newColocatedScenario(t)
	s.setBinding(t, `update episodes set config_snapshot = config_snapshot - 'media_plane_binding' where id = (select episode_id from recordings where id = $1)`, s.fixture.recordingID.Bytes())
	withdrawPublications(t, s.tx, s.fixture.recordingID)
	freshCapture(t, s)
	publishInRecordingEpisode(t, s.tx, s.fixture.recordingID)
	if _, err := fleetClaim(t, s); err != nil {
		t.Fatalf("first attempt: %v", err)
	}
	// The attempt fails back to pending after the last publisher left; the retry must not wait for new media.
	withdrawPublications(t, s.tx, s.fixture.recordingID)
	execCleanupFixture(t, s.tx, `update recording_jobs set state = 'pending', available_at = now() - interval '1 second',
		lease_owner = null, lease_token = null, lease_expires_at = null where id = $1`, s.fixture.jobID.Bytes())
	execCleanupFixture(t, s.tx, `update recording_pipelines set state = 'retryable_failure' where recording_id = $1`, s.fixture.recordingID.Bytes())
	claimed, err := fleetClaim(t, s)
	if err != nil || claimed.ID.Bytes != s.fixture.jobID.Bytes() || claimed.AttemptCount != 2 {
		t.Fatalf("a retry of a capture that already ran waited for a new publication: err=%v attempt=%d", err, claimed.AttemptCount)
	}
}

func TestManualRecordingClaimsBeforeAnyPublication(t *testing.T) {
	s := newColocatedScenario(t)
	s.setBinding(t, `update episodes set config_snapshot = config_snapshot - 'media_plane_binding' where id = (select episode_id from recordings where id = $1)`, s.fixture.recordingID.Bytes())
	withdrawPublications(t, s.tx, s.fixture.recordingID)
	freshCapture(t, s)
	// A host pressed Record in a muted call: the recorder starts at once, so the recording reaches ready and can be stopped.
	setRecordingMode(t, s.tx, s.fixture.recordingID, "manual")
	claimed, err := fleetClaim(t, s)
	if err != nil || claimed.ID.Bytes != s.fixture.jobID.Bytes() {
		t.Fatalf("a manual recording waited for a publication: err=%v", err)
	}
}
