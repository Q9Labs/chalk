package postgres_test

import (
	"context"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
)

// unmuteAfterRead runs unmute once, right after the next plan is read.
type unmuteAfterRead struct {
	captureplan.Repository
	unmute func()
	reads  int
}

func (r *unmuteAfterRead) Reconcile(ctx context.Context, input captureplan.WaitInput) (captureplan.Plan, error) {
	plan, err := r.Repository.Reconcile(ctx, input)
	r.reads++
	if unmute := r.unmute; unmute != nil {
		r.unmute = nil
		unmute()
	}
	return plan, err
}

// An unmute takes the mute's row away. When it lands between the read of the plan and the look at that row, the
// microphone must go on in the plan, as it does when the unmute lands a moment earlier.
func TestAnUnmuteRightAfterThePlanIsReadKeepsTheMicrophone(t *testing.T) {
	pool, input, participant, publication := capturePlanReadFixture(t)
	write := func(statement string, arguments ...any) {
		t.Helper()
		tx, err := pool.Begin(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(context.Background()) }()
		// The rows these writes normally come with do not matter here.
		for _, step := range []func() error{
			func() error {
				_, err := tx.Exec(t.Context(), `set local session_replication_role = replica`)
				return err
			},
			func() error { _, err := tx.Exec(t.Context(), statement, arguments...); return err },
			func() error { return tx.Commit(t.Context()) },
		} {
			if err := step(); err != nil {
				t.Fatal(err)
			}
		}
	}
	repository := &unmuteAfterRead{Repository: postgres.NewRecordingCapturePlanRepositoryWithQueriesAndTransactor(sqlc.New(pool), pool, nil)}
	service := captureplan.NewService(repository, nil)
	held, err := service.Wait(t.Context(), input)
	if err != nil || len(held.Plan.Tracks()) != 1 {
		t.Fatalf("the first plan has %d tracks, want one: %v", len(held.Plan.Tracks()), err)
	}
	for mute := range 14 {
		write(`insert into sync_media_pauses (tenant_id, space_id, episode_id, participant_id, participant_generation, source, publication_id)
			select tenant_id, space_id, episode_id, $2::uuid, 1, 'microphone', $3::text from recordings where id = $1`, input.RecordingID.Bytes(), participant.Bytes(), publication)
		repository.reads, repository.unmute = 0, func() {
			write(`delete from sync_media_pauses where episode_id = (select episode_id from recordings where id = $1)`, input.RecordingID.Bytes())
		}
		input.AfterRevision = held.Plan.Revision()
		change, err := service.Wait(t.Context(), input)
		if err != nil {
			t.Fatal(err)
		}
		if tracks := change.Plan.Tracks(); len(tracks) != 1 || tracks[0] != held.Plan.Tracks()[0] || len(change.Ended) != 0 || repository.reads != 2 {
			t.Fatalf("mute %d: %d reads gave %d tracks and %d ends, want the same track after two reads", mute+1, repository.reads, len(tracks), len(change.Ended))
		}
		held = change
	}
}
