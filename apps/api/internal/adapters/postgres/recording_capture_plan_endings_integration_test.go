package postgres_test

import (
	"context"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
)

// Whatever takes a microphone out of a recording's plan, the recorder learns when that was on the database's clock, so
// that it keeps the sound before it and nothing after.
func TestACapturePlanChangeSaysWhenTheMicrophoneEnded(t *testing.T) {
	const ago = 3 * time.Second
	for name, statements := range map[string][]string{
		"mute": {`insert into sync_media_pauses (tenant_id, space_id, episode_id, participant_id, participant_generation, source, publication_id, created_at)
			select tenant_id, space_id, episode_id, $2::uuid, 1, 'microphone', $3::text, now() - interval '3 seconds' from recordings where id = $1`},
		"role change": {`insert into sync_publication_fences (tenant_id, space_id, episode_id, participant_id, participant_generation, source, external_operation_id, expires_at, created_at)
			select tenant_id, space_id, episode_id, $2::uuid, 1, 'microphone', gen_random_uuid(), now() + interval '5 minutes', now() - interval '3 seconds' from recordings where id = $1 and $3::text <> ''`},
		"publication gone from the call server": {`insert into recording_capture_retired_publications (tenant_id, episode_id, publication_id, created_at)
			select tenant_id, episode_id, $3::text, now() - interval '3 seconds' from recordings where id = $1 and $2::uuid is not null`},
		"microphone closed": {
			// The microphone was open in the first of these and closed in the second. The third changes nothing.
			`insert into provider_operation_observations (tenant_id, episode_id, incarnation, sequence, publications, observation_fingerprint, created_at)
			select tenant_id, episode_id, 1, observed.sequence, jsonb_build_array(jsonb_build_object('participant_id', $2::uuid::text, 'source', 'microphone',
				'enabled', observed.sequence = 2, 'publication_id', case when observed.sequence = 2 then $3::text end)),
				sha256(observed.sequence::text::bytea), now() - make_interval(secs => 9 - 3 * (observed.sequence - 1))
			from recordings, generate_series(2, 4) as observed(sequence) where id = $1`,
			`update provider_operation_observations set created_at = now() - interval '3 seconds'
			where sequence = 3 and episode_id = (select episode_id from recordings where id = $1) and $2::uuid is not null and $3::text <> ''`,
		},
		"microphone closed again": {
			// It was closed and opened once before, and the recorder did not ask in between.
			`insert into provider_operation_observations (tenant_id, episode_id, incarnation, sequence, publications, observation_fingerprint, created_at)
			select tenant_id, episode_id, 1, observed.sequence, jsonb_build_array(jsonb_build_object('participant_id', $2::uuid::text, 'source', 'microphone',
				'enabled', observed.sequence = 3, 'publication_id', case when observed.sequence = 3 then $3::text end)),
				sha256(observed.sequence::text::bytea), now() - make_interval(secs => 9 - 3 * (observed.sequence - 2))
			from recordings, generate_series(2, 4) as observed(sequence) where id = $1`,
		},
		"leave": {
			`update participants set status = 'left', left_at = now() - interval '3 seconds', last_left_reason = 'left' where id = $2::uuid and $1::uuid is not null and $3::text <> ''`,
			`update sync_episode_control set control_revision = 2, folded_state = '{"control_revision": 2, "status": "active", "participants": []}'
			where episode_id = (select episode_id from recordings where id = $1) and $2::uuid is not null and $3::text <> ''`,
		},
		"stop": {`update recording_pipelines set stop_requested_at = now() - interval '3 seconds', stop_operation_id = gen_random_uuid() where recording_id = $1 and $2::uuid is not null and $3::text <> ''`},
	} {
		t.Run(name, func(t *testing.T) {
			pool, input, participant, publication := capturePlanReadFixture(t)
			service := captureplan.NewService(postgres.NewRecordingCapturePlanRepositoryWithQueriesAndTransactor(sqlc.New(pool), pool, nil), nil)
			first, err := service.Wait(t.Context(), input)
			if err != nil || len(first.Plan.Tracks()) != 1 || len(first.Ended) != 0 {
				t.Fatalf("the first plan has %d tracks and %d ends, want one and none: %v", len(first.Plan.Tracks()), len(first.Ended), err)
			}
			tx, err := pool.Begin(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(context.Background()) }()
			// The rows these writes normally come with do not matter here.
			for _, statement := range append([]string{`set local session_replication_role = replica`}, statements...) {
				arguments := []any{input.RecordingID.Bytes(), participant.Bytes(), publication}
				if statement == `set local session_replication_role = replica` {
					arguments = nil
				}
				if _, err := tx.Exec(t.Context(), statement, arguments...); err != nil {
					t.Fatal(err)
				}
			}
			if err := tx.Commit(t.Context()); err != nil {
				t.Fatal(err)
			}
			input.AfterRevision = first.Plan.Revision()
			change, err := service.Wait(t.Context(), input)
			if err != nil {
				t.Fatal(err)
			}
			ended, ok := change.Ended[captureplan.PublicationReference(publication)]
			if !ok || ended > change.Read-ago+100*time.Millisecond || ended < -ago-100*time.Millisecond {
				t.Fatalf("the microphone ended %v into the wait (%v), want about %v", ended, ok, -ago)
			}
		})
	}
}
