package postgres_test

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"slices"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// A capture plan holds ten people. The eleventh entry used to refuse the whole plan, and after three attempts the
// Recording was marked as failed. Here ten people are in the class and one of them closed the tab and came back, so the
// class has eleven entries. Then two more people join.
func TestAClassWithMoreEntriesThanAPlanHoldsIsStillRecorded(t *testing.T) {
	pool, input, teacher, _ := capturePlanReadFixture(t)
	repository := postgres.NewRecordingCapturePlanRepositoryWithQueriesAndTransactor(sqlc.New(pool), pool, nil)
	write := func(statement string, arguments ...any) {
		t.Helper()
		if _, err := pool.Exec(t.Context(), statement, append([]any{input.RecordingID.Bytes()}, arguments...)...); err != nil {
			t.Fatal(err)
		}
	}
	type entry struct {
		ParticipantID     string   `json:"participant_id"`
		DisplayName       string   `json:"display_name"`
		AdmissionRevision int      `json:"admission_revision"`
		Capabilities      []string `json:"capabilities"`
	}
	type publication struct {
		ParticipantID string `json:"participant_id"`
		Source        string `json:"source"`
		Enabled       bool   `json:"enabled"`
		PublicationID string `json:"publication_id"`
	}
	var entries []entry
	var publications []publication
	add := func(id utilities.ID, capabilities ...string) {
		entries = append(entries, entry{id.String(), fmt.Sprintf("Person %d", len(entries)+1), len(entries) + 1, capabilities})
		reference := base64.RawURLEncoding.EncodeToString(fmt.Appendf(nil, `{"c":"session-%d","m":"0","t":"microphone","g":1}`, len(entries)))
		publications = append(publications, publication{id.String(), "microphone", true, "chalk_pub_v1." + reference})
	}
	join := func(identity utilities.ID) utilities.ID {
		t.Helper()
		id := newCapturePlanWakeID(t)
		write(`insert into participants (id, tenant_id, space_id, episode_id, capabilities, generation, status, role, identity_id)
			select $2, tenant_id, space_id, episode_id, '{publishAudio}', 1, 'active', 'collaborator', $3 from recordings where id = $1`, id.Bytes(), identity.Bytes())
		write(`insert into participant_presence_leases (tenant_id, space_id, episode_id, participant_id, generation, expires_at)
			select tenant_id, space_id, episode_id, $2, 1, now() + interval '120 seconds' from recordings where id = $1`, id.Bytes())
		add(id)
		return id
	}
	person := func() utilities.ID {
		t.Helper()
		identity := newCapturePlanWakeID(t)
		write(`insert into identities (id, tenant_id, kind, external_id, display_name) select $2, tenant_id, 'user', $2::uuid::text, 'Person' from recordings where id = $1`, identity.Bytes())
		return identity
	}
	plan := func() captureplan.Plan {
		t.Helper()
		folded, _ := json.Marshal(map[string]any{"control_revision": len(entries), "status": "active", "participants": entries})
		listed, _ := json.Marshal(publications)
		write(`update sync_episode_control set control_revision = $2, folded_state = $3 where episode_id = (select episode_id from recordings where id = $1)`, len(entries), folded)
		write(`insert into provider_operation_observations (tenant_id, episode_id, incarnation, sequence, publications, observation_fingerprint)
			select tenant_id, episode_id, 1, $2 + 1, $3::text::jsonb, sha256($3::text::bytea) from recordings where id = $1`, len(entries), string(listed))
		plan, err := repository.Reconcile(t.Context(), input)
		if err != nil {
			t.Fatalf("a class with %d entries got no plan, so its Recording fails: %v", len(entries), err)
		}
		return plan
	}
	leftOut := func() []string {
		t.Helper()
		var ids []string
		if err := pool.QueryRow(t.Context(), `select array(select jsonb_array_elements_text(metadata->'participants_left_out')) from recordings where id = $1`, input.RecordingID.Bytes()).Scan(&ids); err != nil {
			t.Fatal(err)
		}
		return ids
	}

	add(teacher, "endEpisode")
	returning := person()
	closedTab := join(returning)
	for range 8 {
		join(person())
	}
	back := join(returning)
	recorded := recordedParticipants(plan())
	if len(recorded) != 10 || slices.Contains(recorded, closedTab) || !slices.Contains(recorded, back) || !slices.Contains(recorded, teacher) {
		t.Fatalf("recorded %v, want ten people with the teacher and the new entry %v instead of the old one %v", recorded, back, closedTab)
	}
	if ids := leftOut(); len(ids) != 0 {
		t.Fatalf("the Recording says %v were left out, but only an old entry was", ids)
	}

	eleventh, twelfth := join(person()), join(person())
	recorded = recordedParticipants(plan())
	if len(recorded) != 10 || slices.Contains(recorded, eleventh) || slices.Contains(recorded, twelfth) {
		t.Fatalf("recorded %v, want the ten people who joined first", recorded)
	}
	want := []string{eleventh.String(), twelfth.String()}
	slices.Sort(want)
	if ids := leftOut(); !slices.Equal(ids, want) {
		t.Fatalf("the Recording says %v were left out, want %v", ids, want)
	}
}

func recordedParticipants(plan captureplan.Plan) []utilities.ID {
	var ids []utilities.ID
	for _, track := range plan.Tracks() {
		ids = append(ids, track.ParticipantID)
	}
	return ids
}
