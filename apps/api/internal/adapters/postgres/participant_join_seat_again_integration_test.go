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

	repeated := seat.admit(t)
	if repeated.Earlier == nil || repeated.Earlier.ConnectionID != "sfu-shared" {
		t.Fatalf("the second request reports the earlier answer as %+v", repeated.Earlier)
	}
	second := repeated.Participant.Generation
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

// A call server that could not hand the connection out again has closed it. The earlier answer must then be refused, so its page
// asks for new access instead of joining a call it cannot hear.
func TestStartingOverRefusesTheEarlierAnswer(t *testing.T) {
	seat := newJoiningSeat(t)
	first := seat.admit(t).Participant.Generation
	if err := seat.repository.SetParticipantMediaConnection(seat.ctx, seat.key(), first, "sfu-1"); err != nil {
		t.Fatal(err)
	}
	if unbound := newJoiningSeat(t); unbound.admit(t).Earlier != nil || unbound.admit(t).Earlier == nil {
		t.Fatal("only a repeated request has an earlier answer, also while that answer still opens its media")
	}
	seat.input.StartOver = first
	again := seat.admit(t)
	if again.Participant.Generation != first+1 || again.Earlier != nil {
		t.Fatalf("starting over answered generation %d with earlier answer %+v, want generation %d and none", again.Participant.Generation, again.Earlier, first+1)
	}
	if err := seat.repository.SetParticipantMediaConnection(seat.ctx, seat.key(), again.Participant.Generation, "sfu-2"); err != nil {
		t.Fatal(err)
	}
	if !seat.cancel(t, again.Participant.Generation, "sfu-2") {
		t.Fatal("the seat still counts as handed out twice after it started over")
	}
}

func TestStartingOverTwiceFromOneAnswerHappensOnce(t *testing.T) {
	seat := newJoiningSeat(t)
	seat.input.StartOver = seat.admit(t).Participant.Generation
	faster := seat.admit(t).Participant.Generation
	slower := seat.admit(t)
	if slower.Participant.Generation != faster || slower.Earlier == nil {
		t.Fatalf("the slower request answered generation %d with earlier answer %+v, want the faster one's generation %d kept", slower.Participant.Generation, slower.Earlier, faster)
	}
}

// The API before this change knows only this action, and its call server closes the first answer's connection.
func TestAnOlderAPIStillStartsOver(t *testing.T) {
	seat := newJoiningSeat(t)
	first := seat.admit(t).Participant.Generation
	if _, err := seat.pool.Exec(seat.ctx, `select transition_participant_join_seat($1,$2,$3,$4,$5,'retry')`,
		seat.input.TenantID.Bytes(), seat.input.SpaceID.Bytes(), seat.input.EpisodeID.Bytes(), seat.input.ParticipantID.Bytes(), first); err != nil {
		t.Fatal(err)
	}
	var generation int64
	if err := seat.pool.QueryRow(seat.ctx, `select generation from participants where id = $1`, seat.input.ParticipantID.Bytes()).Scan(&generation); err != nil {
		t.Fatal(err)
	}
	if generation != first+1 {
		t.Fatalf("generation after the older action = %d, want %d", generation, first+1)
	}
}
