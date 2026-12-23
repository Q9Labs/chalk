package postgres

import (
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/synctokens"
)

func (s joiningSeat) key() synctokens.SubjectKey {
	return synctokens.SubjectKey{TenantID: s.input.TenantID, SpaceID: s.input.SpaceID, EpisodeID: s.input.EpisodeID, ParticipantID: s.input.ParticipantID}
}

func (s joiningSeat) cancel(t *testing.T, generation int64, connection string) bool {
	t.Helper()
	cancelled, err := s.repository.CancelParticipantJoin(s.ctx, episodes.CancelParticipantJoinInput{
		TenantID: s.input.TenantID, SpaceID: s.input.SpaceID, EpisodeID: s.input.EpisodeID, ParticipantID: s.input.ParticipantID,
		ParticipantGeneration: generation, MediaConnectionID: connection,
	})
	if err != nil {
		t.Fatalf("cancel join: %v", err)
	}
	return cancelled
}

func (s joiningSeat) lease(t *testing.T) (seat, intent time.Time) {
	t.Helper()
	if err := s.pool.QueryRow(s.ctx, `select seat.expires_at, intent.next_attempt_at from participant_join_seats seat
		join sync_lifecycle_intents intent on intent.participant_id = seat.participant_id and intent.participant_generation = seat.generation
			and intent.intent_name = 'participant_joined' and intent.status = 'pending'
		where seat.participant_id = $1 and seat.state = 'pending'`, s.input.ParticipantID.Bytes()).Scan(&seat, &intent); err != nil {
		t.Fatalf("read the seat's lease: %v", err)
	}
	return seat, intent
}

// The API cannot know which of two answers a browser will use, so the second request must not end the first one's credentials.
func TestASecondRequestForAPendingSeatKeepsTheFirstAnswerUsable(t *testing.T) {
	seat := newJoiningSeat(t)
	first := seat.admit(t).Participant.Generation
	if err := seat.repository.SetParticipantMediaConnection(seat.ctx, seat.key(), first, "sfu-shared"); err != nil {
		t.Fatal(err)
	}
	if _, err := seat.pool.Exec(seat.ctx, `update participant_join_seats set expires_at = now() + interval '5 seconds' where participant_id = $1`, seat.input.ParticipantID.Bytes()); err != nil {
		t.Fatal(err)
	}

	second := seat.admit(t).Participant.Generation
	if second != first {
		t.Fatalf("the second request moved the seat from generation %d to %d, which refuses every credential of the first", first, second)
	}
	var connection string
	if err := seat.pool.QueryRow(seat.ctx, `select coalesce(media_connection_id, '') from participants where id = $1`, seat.input.ParticipantID.Bytes()).Scan(&connection); err != nil {
		t.Fatal(err)
	}
	if connection != "sfu-shared" {
		t.Fatalf("the second request replaced the first answer's media connection with %q", connection)
	}
	expires, attempt := seat.lease(t)
	if left := time.Until(expires); left < time.Minute {
		t.Fatalf("the seat still expires in %s, want a new lease", left)
	}
	if left := time.Until(attempt); left < time.Minute {
		t.Fatalf("Sync still expires the seat in %s, want a new lease", left)
	}

	// Either page may give up while the other joins.
	if seat.cancel(t, first, "sfu-shared") {
		t.Fatal("one page's cancel ended the seat the other page holds")
	}
	seat.lease(t)
}

func TestAPageThatHoldsTheSeatAloneCanStillCancelIt(t *testing.T) {
	seat := newJoiningSeat(t)
	first := seat.admit(t).Participant.Generation
	if err := seat.repository.SetParticipantMediaConnection(seat.ctx, seat.key(), first, "sfu-1"); err != nil {
		t.Fatal(err)
	}
	if !seat.cancel(t, first, "sfu-1") {
		t.Fatal("the cancel left the seat pending")
	}

	// A cancelled seat's credentials are dead for good, so asking again starts a new generation.
	second := seat.admit(t).Participant.Generation
	if second != first+1 {
		t.Fatalf("generation after a cancel = %d, want %d", second, first+1)
	}
	if err := seat.repository.SetParticipantMediaConnection(seat.ctx, seat.key(), second, "sfu-2"); err != nil {
		t.Fatal(err)
	}
	if !seat.cancel(t, second, "sfu-2") {
		t.Fatal("a seat reopened after a cancel cannot be cancelled")
	}
}
