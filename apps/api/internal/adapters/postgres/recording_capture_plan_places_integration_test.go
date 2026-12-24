package postgres_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// A capture plan holds ten people. The eleventh entry used to refuse the whole plan, and after three attempts the
// Recording was marked as failed. Here ten people are in the class and one of them closed the tab and came back, so the
// class has eleven entries. Then two more people join.
func TestAClassWithMoreEntriesThanAPlanHoldsIsStillRecorded(t *testing.T) {
	class := newCrowdedClass(t)
	returning := class.person()
	closedTab := class.join(returning)
	for range 8 {
		class.join(class.person())
	}
	back := class.join(returning)
	recorded := recordedParticipants(class.plan())
	if len(recorded) != 10 || slices.Contains(recorded, closedTab) || !slices.Contains(recorded, back) || !slices.Contains(recorded, class.teacher) {
		t.Fatalf("recorded %v, want ten people with the teacher and the new entry %v instead of the old one %v", recorded, back, closedTab)
	}

	eleventh, twelfth := class.join(class.person()), class.join(class.person())
	recorded = recordedParticipants(class.plan())
	if len(recorded) != 10 || slices.Contains(recorded, eleventh) || slices.Contains(recorded, twelfth) {
		t.Fatalf("recorded %v, want the ten people who joined first", recorded)
	}
	// The old entry of the person who came back is not among them.
	class.waitUntilLeftOut(eleventh, twelfth)
}

// Who was left out is a note. The plan comes while the note hangs, and after it failed, and a later read writes it.
func TestAPlanNeitherWaitsForNorFailsWithTheLeftOutNote(t *testing.T) {
	class := newCrowdedClass(t)
	notes := &stuckNotes{Querier: sqlc.New(class.pool), started: make(chan struct{}, 1), fail: make(chan struct{})}
	class.repository = postgres.NewRecordingCapturePlanRepositoryWithQueriesAndTransactor(notes, class.pool, nil)
	for range 9 {
		class.join(class.person())
	}
	eleventh := class.join(class.person())

	started := time.Now()
	if recorded := recordedParticipants(class.plan()); len(recorded) != 10 {
		t.Fatalf("recorded %v while the note hangs, want ten people", recorded)
	}
	class.reconcile()
	if waited := time.Since(started); waited > time.Second {
		t.Fatalf("two plans took %v while the note hangs", waited)
	}
	<-notes.started
	if ids := class.leftOut(); len(ids) != 0 {
		t.Fatalf("the note hangs, but the Recording already lists %v", ids)
	}
	close(notes.fail)
	class.waitUntilLeftOut(eleventh)
}

// The plan source is a recorder's most frequent read, so who people are is read only when there are too few places.
func TestOnlyACrowdedClassReadsWhoPeopleAre(t *testing.T) {
	class := newCrowdedClass(t)
	reads := &countedEntryReads{Querier: sqlc.New(class.pool)}
	class.repository = postgres.NewRecordingCapturePlanRepositoryWithQueriesAndTransactor(reads, class.pool, nil)
	for range 9 {
		class.join(class.person())
	}
	class.plan()
	class.reconcile()
	if count := reads.count.Load(); count != 0 {
		t.Fatalf("a class with ten entries read who they are %d times", count)
	}
	class.join(class.person())
	class.plan()
	if reads.count.Load() == 0 {
		t.Fatal("a class with eleven entries did not read who they are")
	}
}

// A browser in a hidden tab can ping once a minute, so its lease is 55 to 65 seconds old when it is renewed. That
// person must not go in and out of the plan, because each change cuts their track. Nobody else changes places either
// while only time passes.
func TestALateRenewalCostsNobodyTheirPlace(t *testing.T) {
	class := newCrowdedClass(t)
	late := class.join(class.person())
	for range 8 {
		class.join(class.person())
	}
	waiting := class.join(class.person())
	first := class.plan()
	for _, age := range []int{0, 30, 55, 60, 65, 0, 58, 95} {
		class.write(`update participant_presence_leases set expires_at = clock_timestamp() + make_interval(secs => 120 - $2::int)
			where participant_id = $3 and episode_id = (select episode_id from recordings where id = $1)`, age, late.Bytes())
		if plan := class.reconcile(); plan.Revision() != first.Revision() {
			t.Fatalf("%d s after a renewal the plan is revision %d, want the same revision %d", age, plan.Revision(), first.Revision())
		}
	}

	// Sync closes a socket before 100 s without a renewal, so now the browser is gone and its place goes to whoever waits.
	class.write(`update participant_presence_leases set expires_at = clock_timestamp() + interval '19 seconds'
		where participant_id = $2 and episode_id = (select episode_id from recordings where id = $1)`, late.Bytes())
	recorded := recordedParticipants(class.reconcile())
	if slices.Contains(recorded, late) || !slices.Contains(recorded, waiting) {
		t.Fatalf("recorded %v, want %v in the place of %v, who is gone", recorded, waiting, late)
	}
}

// crowdedClass is a class that starts with its teacher. Everyone who joins has their microphone on.
type crowdedClass struct {
	t            *testing.T
	pool         *pgxpool.Pool
	repository   postgres.RecordingCapturePlanRepository
	input        captureplan.WaitInput
	teacher      utilities.ID
	entries      []map[string]any
	publications []map[string]any
}

func newCrowdedClass(t *testing.T) *crowdedClass {
	t.Helper()
	pool, input, teacher, _ := capturePlanReadFixture(t)
	class := &crowdedClass{t: t, pool: pool, input: input, teacher: teacher}
	class.repository = postgres.NewRecordingCapturePlanRepositoryWithQueriesAndTransactor(sqlc.New(pool), pool, nil)
	class.add(teacher, "endEpisode")
	return class
}

func (class *crowdedClass) write(statement string, arguments ...any) {
	class.t.Helper()
	if _, err := class.pool.Exec(class.t.Context(), statement, append([]any{class.input.RecordingID.Bytes()}, arguments...)...); err != nil {
		class.t.Fatal(err)
	}
}

func (class *crowdedClass) add(id utilities.ID, capabilities ...string) {
	number := len(class.entries) + 1
	reference := base64.RawURLEncoding.EncodeToString(fmt.Appendf(nil, `{"c":"session-%d","m":"0","t":"microphone","g":1}`, number))
	class.entries = append(class.entries, map[string]any{
		"participant_id": id.String(), "display_name": fmt.Sprintf("Person %d", number), "admission_revision": number, "capabilities": capabilities,
	})
	class.publications = append(class.publications, map[string]any{
		"participant_id": id.String(), "source": "microphone", "enabled": true, "publication_id": "chalk_pub_v1." + reference,
	})
}

func (class *crowdedClass) person() utilities.ID {
	class.t.Helper()
	identity := newCapturePlanWakeID(class.t)
	class.write(`insert into identities (id, tenant_id, kind, external_id, display_name)
		select $2, tenant_id, 'user', $2::uuid::text, 'Person' from recordings where id = $1`, identity.Bytes())
	return identity
}

func (class *crowdedClass) join(identity utilities.ID) utilities.ID {
	class.t.Helper()
	id := newCapturePlanWakeID(class.t)
	class.write(`insert into participants (id, tenant_id, space_id, episode_id, capabilities, generation, status, role, identity_id)
		select $2, tenant_id, space_id, episode_id, '{publishAudio}', 1, 'active', 'collaborator', $3 from recordings where id = $1`, id.Bytes(), identity.Bytes())
	class.write(`insert into participant_presence_leases (tenant_id, space_id, episode_id, participant_id, generation, expires_at)
		select tenant_id, space_id, episode_id, $2, 1, now() + interval '120 seconds' from recordings where id = $1`, id.Bytes())
	class.add(id)
	return id
}

// plan tells the database who is in the class now, and reads the plan for it.
func (class *crowdedClass) plan() captureplan.Plan {
	class.t.Helper()
	folded, _ := json.Marshal(map[string]any{"control_revision": len(class.entries), "status": "active", "participants": class.entries})
	listed, _ := json.Marshal(class.publications)
	class.write(`update sync_episode_control set control_revision = $2, folded_state = $3
		where episode_id = (select episode_id from recordings where id = $1)`, len(class.entries), folded)
	class.write(`insert into provider_operation_observations (tenant_id, episode_id, incarnation, sequence, publications, observation_fingerprint)
		select tenant_id, episode_id, 1, $2 + 1, $3::text::jsonb, sha256($3::text::bytea) from recordings where id = $1`, len(class.entries), string(listed))
	return class.reconcile()
}

func (class *crowdedClass) reconcile() captureplan.Plan {
	class.t.Helper()
	plan, err := class.repository.Reconcile(class.t.Context(), class.input)
	if err != nil {
		class.t.Fatalf("a class with %d entries got no plan, so its Recording fails: %v", len(class.entries), err)
	}
	return plan
}

func (class *crowdedClass) leftOut() []string {
	class.t.Helper()
	var ids []string
	if err := class.pool.QueryRow(class.t.Context(), `select array(select jsonb_array_elements_text(metadata->'participants_left_out'))
		from recordings where id = $1`, class.input.RecordingID.Bytes()).Scan(&ids); err != nil {
		class.t.Fatal(err)
	}
	return ids
}

// waitUntilLeftOut reads the plan again and again, as a recorder does, until the Recording lists exactly these people.
func (class *crowdedClass) waitUntilLeftOut(people ...utilities.ID) {
	class.t.Helper()
	var want []string
	for _, id := range people {
		want = append(want, id.String())
	}
	slices.Sort(want)
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		class.reconcile()
		ids := class.leftOut()
		if slices.Equal(ids, want) {
			return
		}
		if time.Now().After(deadline) {
			class.t.Fatalf("the Recording says %v were left out, want %v", ids, want)
		}
	}
}

func recordedParticipants(plan captureplan.Plan) []utilities.ID {
	var ids []utilities.ID
	for _, track := range plan.Tracks() {
		ids = append(ids, track.ParticipantID)
	}
	return ids
}

type countedEntryReads struct {
	sqlc.Querier
	count atomic.Int64
}

func (reads *countedEntryReads) GetRecordingCapturePlanEntries(ctx context.Context, arguments sqlc.GetRecordingCapturePlanEntriesParams) ([]sqlc.GetRecordingCapturePlanEntriesRow, error) {
	reads.count.Add(1)
	return reads.Querier.GetRecordingCapturePlanEntries(ctx, arguments)
}

// stuckNotes hangs on the first note until fail is closed, and then fails it. Later notes are written.
type stuckNotes struct {
	sqlc.Querier
	started, fail chan struct{}
}

func (notes *stuckNotes) NoteRecordingParticipantsLeftOut(ctx context.Context, arguments sqlc.NoteRecordingParticipantsLeftOutParams) error {
	select {
	case <-notes.fail:
		return notes.Querier.NoteRecordingParticipantsLeftOut(ctx, arguments)
	default:
	}
	notes.started <- struct{}{}
	<-notes.fail
	return errors.New("the note failed")
}
