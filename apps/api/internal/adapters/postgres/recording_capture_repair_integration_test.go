package postgres_test

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

// settle runs the step of the maintenance cycle, and returns the events it logged about this Recording.
func (c *committedCall) settle(t *testing.T) []string {
	t.Helper()
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
	defer slog.SetDefault(previous)
	if err := postgres.NewRecordingPipelineRepository(sqlc.New(c.pool)).SettleCaptureMisses(t.Context()); err != nil {
		t.Fatal(err)
	}
	events := []string{}
	for line := range strings.Lines(logs.String()) {
		var entry struct {
			Level       string `json:"level"`
			Event       string `json:"event"`
			RecordingID string `json:"recording_id"`
			Source      string `json:"source"`
			ErrorCode   string `json:"error_code"`
		}
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatal(err)
		}
		if entry.RecordingID == c.RecordingID.String() {
			events = append(events, strings.TrimSpace(strings.Join([]string{entry.Level, entry.Event, entry.Source, entry.ErrorCode}, " ")))
		}
	}
	return events
}

func (c *committedCall) lastMoments(t *testing.T, kind, id string) map[string]string {
	t.Helper()
	rows, err := c.pool.Query(t.Context(), `select distinct on (moment->>$3) moment->>$3, coalesce(moment->>'marks', moment->'card'->>'title', 'gone')
		from recording_moments where recording_id=$1 and kind=$2 order by moment->>$3, ordinal desc`, c.RecordingID.Bytes(), kind, id)
	if err != nil {
		t.Fatal(err)
	}
	last := map[string]string{}
	var key, value string
	if _, err := pgx.ForEachRow(rows, []any{&key, &value}, func() error { last[key] = value; return nil }); err != nil {
		t.Fatal(err)
	}
	return last
}

func TestMissedMomentsAreSavedAgainWhileTheClassRecords(t *testing.T) {
	pool := stoppedCompletionPool(t)
	call := newCommittedCall(t, pool)
	const putCard = `insert into sync_agent_cards(tenant_id,space_id,episode_id,card_id,revision,revision_count,sender_participant_id,payload,created_at,updated_at)
		select tenant_id,space_id,episode_id,'CARD',1,1,id,'{"title":"CARD","audience":null}',now(),now() from participants where episode_id=$1 limit 1`
	card := func(name string) string { return strings.ReplaceAll(putCard, "CARD", name) }
	secondPage := `insert into sync_document_annotation_layers(tenant_id,space_id,episode_id,document_id,page,layer_id,started_at_ms,marks)
		select tenant_id,space_id,episode_id,document_id,2,gen_random_uuid(),started_at_ms,'{"late":{"created_revision":1}}' from sync_document_annotation_layers where episode_id=$1`
	call.live(t, card("kept"), card("removed"))
	if events := call.settle(t); len(events) != 0 {
		t.Fatalf("nothing was missed, but the cycle logged %q", events)
	}

	holder := call.begin(t)
	execCleanupFixture(t, holder, `select 1 from recordings where id=$1 for update`, call.RecordingID.Bytes())
	call.live(t, turnPage, secondPage, `delete from sync_document_annotation_layers where episode_id=$1 and page=1`,
		`delete from sync_agent_cards where episode_id=$1 and card_id='removed'`, card("added"))
	if err := holder.Rollback(t.Context()); err != nil {
		t.Fatal(err)
	}
	if events, want := call.settle(t), []string{"ERROR recording.capture_missed presented_file 55P03", "INFO recording.capture_repaired"}; !slices.Equal(events, want) {
		t.Errorf("the cycle logged %q, want %q", events, want)
	}
	var page, live int
	if err := pool.QueryRow(t.Context(), `select (select page from recording_presented_files where recording_id=$1 order by revision desc limit 1),
		(select page from sync_presenting_documents where episode_id=$2)`, call.RecordingID.Bytes(), call.EpisodeID.Bytes()).Scan(&page, &live); err != nil || page != live {
		t.Errorf("the video shows page %d and the class page %d (%v)", page, live, err)
	}
	if pages := call.lastMoments(t, "page_marks", "page"); len(pages) != 2 || pages["1"] != "[]" || !strings.Contains(pages["2"], "created_revision") {
		t.Errorf("the video shows marks %v, want none on page 1 and the new one on page 2", pages)
	}
	if cards := call.lastMoments(t, "card", "card_id"); len(cards) != 3 || cards["kept"] != "kept" || cards["added"] != "added" || cards["removed"] != "gone" {
		t.Errorf("the video shows cards %v", cards)
	}
	saved := call.savedRows(t)
	if events := call.settle(t); len(events) != 0 || call.savedRows(t) != saved {
		t.Errorf("a second cycle logged %q and saved %d more", events, call.savedRows(t)-saved)
	}

	// The class ends before the next cycle. The miss is still reported, and nothing is saved.
	call.holdRecording(t)
	call.live(t, turnPage)
	if _, err := pool.Exec(t.Context(), `update recording_pipelines set stop_requested_at=now(), stop_operation_id=gen_random_uuid() where recording_id=$1`, call.RecordingID.Bytes()); err != nil {
		t.Fatal(err)
	}
	if events, want := call.settle(t), []string{"ERROR recording.capture_missed presented_file 55P03"}; !slices.Equal(events, want) || call.savedRows(t) != saved {
		t.Errorf("after the stop the cycle logged %q, want %q", events, want)
	}
}

func (c *presentedCall) takeLimits(t *testing.T) []string {
	t.Helper()
	rows, err := c.tx.Query(t.Context(), `with taken as (delete from recording_capture_misses where recording_id=$1 returning id, source||' '||error_code as miss) select miss from taken order by id`, c.RecordingID.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	limits, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	return limits
}

func TestEachRecordingLimitLeavesOneMissAndOneWarning(t *testing.T) {
	call := newMomentCall(t)
	call.attempt(t)
	call.commit(t)
	id := call.RecordingID.Bytes()
	moment := func(kind string, bytes int) {
		t.Helper()
		execCleanupFixture(t, call.tx, `select save_recording_moment($1,$2,$3,null,jsonb_build_object('fill',repeat('x',$4)))`, call.TenantID.Bytes(), call.EpisodeID.Bytes(), kind, bytes)
	}
	page := int32(1)
	turn := func() {
		t.Helper()
		page++
		call.show(t, shownFile{document: call.document, page: page, started: call.started})
	}
	zoom := int32(100)
	scroll := func() {
		t.Helper()
		zoom++
		execCleanupFixture(t, call.tx, `update sync_presenting_documents set zoom=$2 where episode_id=$1`, call.EpisodeID.Bytes(), zoom)
		call.commit(t)
	}
	usedFiles := func(revision int) {
		t.Helper()
		execCleanupFixture(t, call.tx, `update recording_presented_files set revision=$2 where recording_id=$1 and revision=(select max(revision) from recording_presented_files where recording_id=$1)`, id, revision)
	}
	usedMoments := func(ordinal, bytes int) {
		t.Helper()
		execCleanupFixture(t, call.tx, `delete from recording_moments where recording_id=$1`, id)
		execCleanupFixture(t, call.tx, `insert into recording_moments(recording_id,ordinal,at_ms,kind,moment,total_bytes) values($1,$2,0,'checkpoint','{}',$3)`, id, ordinal, bytes)
	}
	for _, limit := range []struct {
		name        string
		below, over func()
		change      func()
	}{
		{"scroll", func() { usedFiles(11_998) }, func() { usedFiles(15_000) }, scroll},
		{"presented_file", func() { usedFiles(15_998) }, func() { usedFiles(20_000) }, turn},
		{"moments", func() { usedMoments(159_998, 10) }, func() { usedMoments(200_000, 10) }, func() { moment("card", 10) }},
		{"moment_bytes", func() { usedMoments(1, 20_132_500) }, func() { usedMoments(1, 25_165_800) }, func() { moment("card", 100) }},
		{"pointer_bytes", func() { usedMoments(1, 10_066_100) }, func() { usedMoments(1, 12_582_900) }, func() { moment("pointer", 200) }},
	} {
		limit.below()
		limit.change()
		if got := call.takeLimits(t); len(got) != 0 {
			t.Errorf("%s: below 80%% it left %q", limit.name, got)
		}
		limit.change()
		limit.change()
		if got := call.takeLimits(t); !slices.Equal(got, []string{limit.name + " near_limit"}) {
			t.Errorf("%s: above 80%% it left %q, want one warning", limit.name, got)
		}
		limit.over()
		before := call.saved(t) + len(call.kinds(t))
		limit.change()
		limit.change()
		if got := call.takeLimits(t); !slices.Equal(got, []string{limit.name + " limit"}) || call.saved(t)+len(call.kinds(t)) != before {
			t.Errorf("%s: over the limit it left %q, want one miss and nothing saved", limit.name, got)
		}
	}
	usedMoments(1, 10)
	moment("card", 800_000)
	moment("card", 900_000)
	moment("card", 1<<20)
	moment("card", 2<<20)
	if got := call.takeLimits(t); !slices.Equal(got, []string{"moment_size near_limit", "moment_size limit"}) {
		t.Errorf("big moments left %q", got)
	}
}

func TestAVideoWithTooManyAssetsLeavesAMiss(t *testing.T) {
	for _, test := range []struct {
		pages int32
		want  []string
	}{{150, []string{}}, {210, []string{"video_assets near_limit"}}, {260, []string{"video_assets limit"}}} {
		call := newPresentedCall(t)
		pages := make([]int32, test.pages)
		for index := range pages {
			pages[index] = int32(index) + 1
		}
		document := call.file(t, pages, nil)
		call.attempt(t)
		call.commit(t)
		call.ready.ReadyAt = time.Now().UTC().Truncate(time.Microsecond)
		if _, err := call.lifecycle.PublishReady(t.Context(), call.ready); err != nil {
			t.Fatal(err)
		}
		at := time.Now().UnixMilli()
		execCleanupFixture(t, call.tx, `insert into recording_presented_files(recording_id,revision,at_ms,document_id,page,started_at_ms) select $1,number,$3::bigint+number,$2,number,$3 from generate_series(1,$4::integer) number`,
			call.RecordingID.Bytes(), document.Bytes(), at, test.pages)
		time.Sleep(time.Duration(test.pages+5) * time.Millisecond)
		call.complete(t)
		if got := call.takeLimits(t); !slices.Equal(got, test.want) {
			t.Errorf("a video of %d pages left %q, want %q", test.pages, got, test.want)
		}
	}
}
