package postgres_test

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordinglifecycle"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// momentCall is a recorded class whose teacher presents a file, writes on it, points at it and has an AI's cards up.
type momentCall struct {
	*presentedCall
	document utilities.ID
	started  time.Time
	revision int
}

func newMomentCall(t *testing.T) *momentCall {
	t.Helper()
	call := &momentCall{presentedCall: newPresentedCall(t), started: time.Now().Add(-time.Minute), revision: 1}
	call.document = call.file(t, []int32{1}, nil)
	call.show(t, shownFile{document: call.document, page: 1, started: call.started})
	return call
}

func (c *momentCall) commit(t *testing.T) {
	t.Helper()
	c.presentedCall.commit(t)
	const saved = "recording_page_marks_changed, recording_card_changed, recording_moments_follow_capture"
	execCleanupFixture(t, c.tx, `set constraints `+saved+` immediate`)
	execCleanupFixture(t, c.tx, `set constraints `+saved+` deferred`)
	time.Sleep(2 * time.Millisecond)
}

func (c *momentCall) mark(id string) string {
	return fmt.Sprintf(`{"draft":{"mark_id":"%s"},"author":{"participant_id":"%s","display_name":"Teacher","color":"#e55050"},"created_revision":%d,"committed_at_ms":%d,"expires_at_ms":null}`,
		id, c.presenter, c.revision, time.Now().UnixMilli())
}

// open stores the page's first mark, as Sync does when somebody first writes on a page.
func (c *momentCall) open(t *testing.T, id string) {
	t.Helper()
	execCleanupFixture(t, c.tx, `insert into sync_document_annotation_layers(tenant_id,space_id,episode_id,document_id,page,layer_id,started_at_ms,marks) values($1,$2,$3,$4,1,$5,$6,jsonb_build_object($7::text,$8::jsonb))`,
		c.TenantID.Bytes(), c.SpaceID.Bytes(), c.EpisodeID.Bytes(), c.document.Bytes(), newCaptureRetryID(t).Bytes(), c.started.UnixMilli(), id, c.mark(id))
	c.commit(t)
}

func (c *momentCall) change(t *testing.T, change string) {
	t.Helper()
	c.revision++
	execCleanupFixture(t, c.tx, `update sync_document_annotation_layers set revision=$2, last_change=$3::jsonb where document_id=$1`, c.document.Bytes(), c.revision, change)
	c.commit(t)
}

func (c *momentCall) card(t *testing.T, id, audience, title string) {
	t.Helper()
	execCleanupFixture(t, c.tx, `insert into sync_agent_cards(tenant_id,space_id,episode_id,card_id,revision,revision_count,sender_participant_id,payload,created_at,updated_at)
		values($1,$2,$3,$4,1,1,$5,jsonb_build_object('title',$6::text,'audience',$7::jsonb,'responders',null),now(),now())
		on conflict (tenant_id,episode_id,card_id) do update set payload=excluded.payload`,
		c.TenantID.Bytes(), c.SpaceID.Bytes(), c.EpisodeID.Bytes(), id, c.presenter.Bytes(), title, audience)
	c.commit(t)
}

func (c *momentCall) kinds(t *testing.T) []string {
	t.Helper()
	rows, err := sqlc.New(c.tx).ListRecordingMoments(t.Context(), sqlc.ListRecordingMomentsParams{TenantID: cleanupUUID(c.TenantID), RecordingID: cleanupUUID(c.RecordingID)})
	if err != nil {
		t.Fatal(err)
	}
	kinds := make([]string, 0, len(rows))
	for _, row := range rows {
		kinds = append(kinds, row.Kind)
	}
	return kinds
}

type frozenMoment struct {
	AtMS        int64             `json:"atMs"`
	Kind        string            `json:"kind"`
	PageAssetID string            `json:"pageAssetId"`
	PresenterID string            `json:"presenterId"`
	Marks       []json.RawMessage `json:"marks"`
	CardID      string            `json:"cardId"`
	Card        *struct {
		Title    string          `json:"title"`
		Audience json.RawMessage `json:"audience"`
	} `json:"card"`
	Samples [][3]float64 `json:"samples"`
}

func TestLiveMomentsAreFrozenWithTheRecording(t *testing.T) {
	ctx := t.Context()
	call := newMomentCall(t)
	const everyone = `null`
	onlySome := `["` + call.presenter.String() + `"]`

	call.open(t, "before")
	call.card(t, "before", everyone, "Before class")
	call.card(t, "private", onlySome, "Only for you")
	if kinds := call.kinds(t); len(kinds) != 0 {
		t.Fatalf("saved %v before capture, want nothing", kinds)
	}
	call.attempt(t)
	call.commit(t)
	call.ready.ReadyAt = time.Now().UTC().Truncate(time.Microsecond)
	if _, err := call.lifecycle.PublishReady(ctx, call.ready); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)

	call.change(t, `{"kind":"upsert","mark":`+call.mark("during")+`}`)
	// Who may draw changed. That says nothing about the marks.
	call.revision++
	execCleanupFixture(t, call.tx, `update sync_document_annotation_layers set revision=$2, last_change=null where document_id=$1`, call.document.Bytes(), call.revision)
	call.commit(t)
	call.card(t, "quiz", everyone, "Quiz")
	call.card(t, "quiz", onlySome, "Now private")
	pointed := time.Now().UnixMilli()
	execCleanupFixture(t, call.tx, `select save_recording_moment($1,$2,'pointer',$3::bigint,jsonb_build_object('surface','page','document_id',$4::text,'page',1,'participant_id',$5::text,'name','Teacher','color','#e55050',
		'samples',jsonb_build_array(jsonb_build_array($3::bigint-3600000,1,1),jsonb_build_array($3::bigint,2,2))))`,
		call.TenantID.Bytes(), call.EpisodeID.Bytes(), pointed, call.document.String(), call.presenter.String())
	time.Sleep(2 * time.Millisecond)
	// The file is taken down, and Sync drops its layers.
	execCleanupFixture(t, call.tx, `delete from sync_document_annotation_layers where document_id=$1`, call.document.Bytes())
	call.commit(t)
	want := []string{"checkpoint", "page_marks", "card", "page_change", "card", "card", "pointer", "page_marks"}
	if kinds := call.kinds(t); !slices.Equal(kinds, want) {
		t.Fatalf("saved %v, want %v", kinds, want)
	}

	stoppedAt := time.Now().UTC().Truncate(time.Microsecond)
	call.end(t)
	call.commit(t)
	call.card(t, "late", everyone, "After class")
	if kinds := call.kinds(t); !slices.Equal(kinds, want) {
		t.Fatalf("saved %v after the class ended, want %v", kinds, want)
	}
	if _, err := call.lifecycle.PublishStopped(ctx, recordinglifecycle.StoppedInput{Authority: call.ready.Authority, RequestKey: "stopped-after-end", StoppedAt: stoppedAt}); err != nil {
		t.Fatalf("stopped report: %v", err)
	}
	call.save(t, "opus")
	call.key(t)
	if _, err := call.repository.CompleteCapture(ctx, call.lease, newCaptureRetryID(t)); err != nil {
		t.Fatalf("complete the capture: %v", err)
	}
	call.commit(t)
	if kinds := call.kinds(t); len(kinds) != 0 {
		t.Fatalf("%v outlived the capture, want nothing", kinds)
	}

	var key string
	if err := call.tx.QueryRow(ctx, `select object_key from recording_presentation_assets where asset_kind='live_moments'`).Scan(&key); err != nil {
		t.Fatalf("no frozen live moments: %v", err)
	}
	var frozen struct {
		RecordingID string         `json:"recordingId"`
		Moments     []frozenMoment `json:"moments"`
	}
	if err := json.Unmarshal(call.objects.bodies[key], &frozen); err != nil {
		t.Fatal(err)
	}
	if body := string(call.objects.bodies[key]); strings.Contains(body, "private") || strings.Contains(body, "audience") || strings.Contains(body, "Only for you") {
		t.Fatalf("a private card is in the video's file: %s", body)
	}
	var got []string
	page := "presented_page:" + call.document.String() + ":1"
	for index, moment := range frozen.Moments {
		got = append(got, moment.Kind)
		if index > 0 && moment.AtMS < frozen.Moments[index-1].AtMS || (index < 3) != (moment.AtMS == 0) {
			t.Errorf("moment %d (%s) is at %d", index, moment.Kind, moment.AtMS)
		}
		if strings.HasPrefix(moment.Kind, "page_") && (moment.PageAssetID != page || moment.PresenterID != call.presenter.String()) {
			t.Errorf("moment %d is on page %q of %q", index, moment.PageAssetID, moment.PresenterID)
		}
	}
	if frozen.RecordingID != call.RecordingID.String() || !slices.Equal(got, want) {
		t.Fatalf("frozen %v for %s, want %v", got, frozen.RecordingID, want)
	}
	if first, last := frozen.Moments[1], frozen.Moments[7]; len(first.Marks) != 1 || len(last.Marks) != 0 {
		t.Errorf("the page starts with %d marks and ends with %d, want 1 and 0", len(first.Marks), len(last.Marks))
	}
	if before, quiz, withdrawn := frozen.Moments[2], frozen.Moments[4], frozen.Moments[5]; before.Card == nil || before.Card.Title != "Before class" || quiz.Card == nil || quiz.Card.Title != "Quiz" || withdrawn.CardID != "quiz" || withdrawn.Card != nil {
		t.Errorf("cards are %+v, %+v and %+v", before, quiz, withdrawn)
	}
	if samples := frozen.Moments[6].Samples; len(samples) != 1 || samples[0][1] != 2 || samples[0][0] != float64(frozen.Moments[6].AtMS) {
		t.Errorf("pointer samples %v, want only the one inside the recording", samples)
	}
}

func TestRecordingMomentsStopAtTheirLimit(t *testing.T) {
	call := newMomentCall(t)
	call.attempt(t)
	call.commit(t)
	save := func(kind string, bytes int) {
		t.Helper()
		execCleanupFixture(t, call.tx, `select save_recording_moment($1,$2,$3,null,jsonb_build_object('fill',repeat('x',$4)))`, call.TenantID.Bytes(), call.EpisodeID.Bytes(), kind, bytes)
	}
	count := func(kind string) (saved int) {
		t.Helper()
		if err := call.tx.QueryRow(t.Context(), `select count(*) from recording_moments where recording_id=$1 and kind=$2`, call.RecordingID.Bytes(), kind).Scan(&saved); err != nil {
			t.Fatal(err)
		}
		return saved
	}
	save("card", 2<<20)
	if saved := count("card"); saved != 0 {
		t.Fatal("saved a moment over one megabyte")
	}
	for range 16 {
		save("pointer", 1_000_000)
	}
	if saved := count("pointer"); saved != 12 {
		t.Fatalf("saved %d megabytes of pointing, want 12", saved)
	}
	save("page_change", 1000)
	if saved := count("page_change"); saved != 1 {
		t.Fatal("pointing left no room for writing")
	}
	if err := sqlc.New(call.tx).DeleteRecordingMoments(t.Context(), cleanupUUID(call.RecordingID)); err != nil {
		t.Fatal(err)
	}
	if kinds := call.kinds(t); len(kinds) != 0 {
		t.Fatalf("%d moments left after the recording was deleted", len(kinds))
	}
}
