package postgres_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordinglifecycle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// typedObjects keeps every object with its content type and takes calls from several goroutines.
type typedObjects struct {
	mu      sync.Mutex
	objects map[string]objectstorage.PutObjectInput
	bodies  map[string][]byte
}

func newTypedObjects() *typedObjects {
	return &typedObjects{objects: map[string]objectstorage.PutObjectInput{}, bodies: map[string][]byte{}}
}

func (s *typedObjects) PutObject(_ context.Context, input objectstorage.PutObjectInput) (objectstorage.Object, error) {
	body, err := io.ReadAll(input.Body)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.objects[input.Key], s.bodies[input.Key] = input, body
	return s.object(input.Key), err
}

func (s *typedObjects) GetObject(_ context.Context, key string) (objectstorage.ObjectReader, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.objects[key]; !exists {
		return objectstorage.ObjectReader{}, objectstorage.ErrObjectNotFound
	}
	return objectstorage.ObjectReader{Object: s.object(key), Body: io.NopCloser(bytes.NewReader(s.bodies[key]))}, nil
}

func (s *typedObjects) object(key string) objectstorage.Object {
	return objectstorage.Object{Key: key, ETag: "etag", VersionID: "version", ContentType: s.objects[key].ContentType, Size: int64(len(s.bodies[key]))}
}

// presentedCall is a recorded class whose teacher presents files.
type presentedCall struct {
	*recordedCall
	objects   *typedObjects
	presenter utilities.ID
}

func newPresentedCall(t *testing.T) *presentedCall {
	t.Helper()
	tx, repository, identity := newCaptureRetryFixture(t)
	call := &presentedCall{recordedCall: newRecordedCall(t, tx, repository, identity), objects: newTypedObjects(), presenter: newCaptureRetryID(t)}
	freezer, err := recordingpresentation.NewFreezer(postgres.NewRecordingPresentationCompletionSourceRepository(sqlc.New(tx)), call.objects)
	if err != nil {
		t.Fatal(err)
	}
	call.repository = call.repository.WithRecordingPresentationFreezer(freezer)
	execCleanupFixture(t, tx, `insert into participants(id,tenant_id,space_id,episode_id,capabilities,generation,status,role) values($1,$2,$3,$4,'{publishScreen}',1,'active','collaborator')`,
		call.presenter.Bytes(), call.TenantID.Bytes(), call.SpaceID.Bytes(), call.EpisodeID.Bytes())
	execCleanupFixture(t, tx, `insert into sync_presenting_states(tenant_id,space_id,episode_id) values($1,$2,$3)`, call.TenantID.Bytes(), call.SpaceID.Bytes(), call.EpisodeID.Bytes())
	return call
}

// file adds a file whose listed pages have a picture. The picture of a missing page is listed but gone from storage.
func (c *presentedCall) file(t *testing.T, ready, missing []int32) utilities.ID {
	t.Helper()
	documentID := newCaptureRetryID(t)
	execCleanupFixture(t, c.tx, `insert into presenting_documents(tenant_id,space_id,episode_id,document_id,attachment_id,created_by_participant_id,created_by_participant_generation,file_name,mime_type,byte_length,source_object_key,source_sha256,status)
		values($1,$2,$3,$4,$5,$6,1,'lesson.pdf','application/pdf',1,'source',decode(repeat('00',32),'hex'),'ready')`,
		c.TenantID.Bytes(), c.SpaceID.Bytes(), c.EpisodeID.Bytes(), documentID.Bytes(), newCaptureRetryID(t).Bytes(), c.presenter.Bytes())
	for _, page := range append(slices.Clone(ready), missing...) {
		key := "pages/" + documentID.String() + "/" + string('0'+page)
		execCleanupFixture(t, c.tx, `insert into presenting_document_pages(tenant_id,space_id,document_id,page,width,height,status,image_key,thumbnail_key) values($1,$2,$3,$4,1600,900,'ready',$5,$5)`,
			c.TenantID.Bytes(), c.SpaceID.Bytes(), documentID.Bytes(), page, key)
		if slices.Contains(ready, page) {
			_, _ = c.objects.PutObject(t.Context(), objectstorage.PutObjectInput{Key: key, ContentType: "image/webp", Body: strings.NewReader(key)})
		}
	}
	return documentID
}

type shownFile struct {
	document utilities.ID
	page     int32
	started  time.Time
	view     *recordingpresentation.PageView
}

// show writes the presented files as Sync does: it replaces every row, whatever changed.
func (c *presentedCall) show(t *testing.T, files ...shownFile) {
	t.Helper()
	time.Sleep(2 * time.Millisecond)
	execCleanupFixture(t, c.tx, `delete from sync_presenting_documents where episode_id=$1`, c.EpisodeID.Bytes())
	for index, file := range files {
		zoom, viewX, viewY := int32(recordingpresentation.WholePageZoom), (*int32)(nil), (*int32)(nil)
		if file.view != nil {
			zoom = file.view.Zoom
			if center := file.view.Center; center != nil {
				viewX, viewY = &center.X, &center.Y
			}
		}
		execCleanupFixture(t, c.tx, `insert into sync_presenting_documents(tenant_id,space_id,episode_id,document_id,presenter_id,presenter_generation,position,page,started_at_ms,zoom,view_x,view_y) values($1,$2,$3,$4,$5,1,$6,$7,$8,$9,$10,$11)`,
			c.TenantID.Bytes(), c.SpaceID.Bytes(), c.EpisodeID.Bytes(), file.document.Bytes(), c.presenter.Bytes(), index+1, file.page, file.started.UnixMilli(), zoom, viewX, viewY)
	}
	c.commit(t)
}

// commit runs what waits for the commit, which this test never reaches.
func (c *presentedCall) commit(t *testing.T) {
	t.Helper()
	execCleanupFixture(t, c.tx, `set constraints recording_presented_file_changed, recording_presented_files_follow_capture immediate`)
	execCleanupFixture(t, c.tx, `set constraints recording_presented_file_changed, recording_presented_files_follow_capture deferred`)
}

func (c *presentedCall) saved(t *testing.T) int {
	t.Helper()
	var count int
	if err := c.tx.QueryRow(t.Context(), `select count(*) from recording_presented_files where recording_id=$1`, c.RecordingID.Bytes()).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

// complete ends the class and freezes its video.
func (c *presentedCall) complete(t *testing.T) {
	t.Helper()
	stoppedAt := time.Now().UTC().Truncate(time.Microsecond)
	c.end(t)
	c.commit(t)
	if _, err := c.lifecycle.PublishStopped(t.Context(), recordinglifecycle.StoppedInput{Authority: c.ready.Authority, RequestKey: "stopped-after-end", StoppedAt: stoppedAt}); err != nil {
		t.Fatalf("stopped report: %v", err)
	}
	c.save(t, "opus")
	c.key(t)
	if _, err := c.repository.CompleteCapture(t.Context(), c.lease, newCaptureRetryID(t)); err != nil {
		t.Fatalf("complete the capture: %v", err)
	}
	c.commit(t)
}

type frozenPresentedFiles struct {
	RecordingID string `json:"recordingId"`
	Moments     []struct {
		AtMS int64 `json:"atMs"`
		Page *struct {
			AssetID     string                          `json:"assetId"`
			StartedAtMS int64                           `json:"startedAtMs"`
			View        *recordingpresentation.PageView `json:"view"`
		} `json:"page"`
	} `json:"moments"`
}

func TestPresentedFilesAreFrozenWithTheRecording(t *testing.T) {
	ctx := t.Context()
	call := newPresentedCall(t)
	lesson, homework := call.file(t, []int32{1, 2}, []int32{3}), call.file(t, []int32{1}, nil)
	before := time.Now().Add(-time.Minute)
	atLesson := func(page int32) shownFile { return shownFile{document: lesson, page: page, started: before} }

	call.show(t, atLesson(1))
	if count := call.saved(t); count != 0 {
		t.Fatalf("saved %d page turns before capture, want none", count)
	}
	call.attempt(t)
	call.commit(t)
	call.ready.ReadyAt = time.Now().UTC().Truncate(time.Microsecond)
	if _, err := call.lifecycle.PublishReady(ctx, call.ready); err != nil {
		t.Fatal(err)
	}
	call.show(t, atLesson(2))
	call.show(t, atLesson(2))
	zoomed := atLesson(2)
	zoomed.view = &recordingpresentation.PageView{Zoom: 175}
	call.show(t, zoomed)
	scrolled := zoomed
	scrolled.view = &recordingpresentation.PageView{Zoom: 175, Center: &recordingpresentation.PagePoint{X: 32_768, Y: 65_535}}
	call.show(t, scrolled)
	call.show(t, scrolled)
	call.show(t, atLesson(2), shownFile{document: homework, page: 1, started: time.Now()})
	call.show(t, atLesson(3))
	call.show(t)
	if count := call.saved(t); count != 7 {
		t.Fatalf("saved %d changes, want the first page, three turns, a zoom, a scroll and the end", count)
	}
	time.Sleep(2 * time.Millisecond)
	call.complete(t)
	if count := call.saved(t); count != 0 {
		t.Fatalf("%d page turns outlived the capture, want none", count)
	}

	rows, err := call.tx.Query(ctx, `select asset.asset_kind, asset.asset_id, asset.object_key from recording_presentation_assets asset
		where asset.asset_kind in ('presented_files','presented_page') order by asset.ordinal`)
	if err != nil {
		t.Fatal(err)
	}
	var kinds, ids []string
	var frozen frozenPresentedFiles
	for rows.Next() {
		var kind, id, key string
		if err := rows.Scan(&kind, &id, &key); err != nil {
			t.Fatal(err)
		}
		if call.objects.bodies[key] == nil {
			t.Fatalf("%s is not in storage", id)
		}
		if kinds, ids = append(kinds, kind), append(ids, id); kind == "presented_files" {
			if err := json.Unmarshal(call.objects.bodies[key], &frozen); err != nil {
				t.Fatal(err)
			}
		}
	}
	pages := []string{"presented_page:" + lesson.String() + ":1", "presented_page:" + lesson.String() + ":2", "presented_page:" + homework.String() + ":1"}
	if err := rows.Err(); err != nil || !slices.Equal(ids, append(slices.Clone(pages), "presented_files")) || kinds[3] != "presented_files" {
		t.Fatalf("frozen assets %v of kinds %v (%v)", ids, kinds, err)
	}
	// The picture of the lesson's third page is gone, so nothing shows from there on.
	want := []string{pages[0], pages[1], pages[1], pages[1], pages[2], "", ""}
	views := []*recordingpresentation.PageView{nil, nil, zoomed.view, scrolled.view, nil}
	if frozen.RecordingID != call.RecordingID.String() || len(frozen.Moments) != len(want) {
		t.Fatalf("frozen presented files %+v, want %d moments", frozen, len(want))
	}
	for index, moment := range frozen.Moments {
		got := ""
		if moment.Page != nil {
			got = moment.Page.AssetID
			if !reflect.DeepEqual(moment.Page.View, views[index]) {
				t.Errorf("moment %d shows the part %+v, want %+v", index, moment.Page.View, views[index])
			}
			if moment.Page.StartedAtMS > moment.AtMS || (index < 4 && moment.Page.StartedAtMS > -59_000) {
				t.Errorf("moment %d at %d started at %d", index, moment.AtMS, moment.Page.StartedAtMS)
			}
		}
		if got != want[index] || (index == 0) != (moment.AtMS == 0) {
			t.Errorf("moment %d at %d shows %q, want %q", index, moment.AtMS, got, want[index])
		}
	}
}

func TestScrollingLeavesRoomForPageTurns(t *testing.T) {
	call := newPresentedCall(t)
	lesson := shownFile{document: call.file(t, []int32{1, 2}, nil), page: 1, started: time.Now().Add(-time.Minute)}
	call.show(t, lesson)
	call.attempt(t)
	call.commit(t)
	execCleanupFixture(t, call.tx, `update recording_presented_files set revision=15000 where recording_id=$1`, call.RecordingID.Bytes())
	lesson.view = &recordingpresentation.PageView{Zoom: 175, Center: &recordingpresentation.PagePoint{X: 1, Y: 2}}
	call.show(t, lesson)
	if count := call.saved(t); count != 1 {
		t.Fatalf("saved %d changes, want scrolling to stop at its share", count)
	}
	lesson.page = 2
	call.show(t, lesson)
	call.show(t)
	if count := call.saved(t); count != 3 {
		t.Fatalf("saved %d changes, want the page turn and the end too", count)
	}
}

func TestRecordingDeleteErasesPresentedFiles(t *testing.T) {
	ctx := t.Context()
	call := newPresentedCall(t)
	call.attempt(t)
	call.show(t, shownFile{document: call.file(t, []int32{1}, nil), page: 1, started: time.Now()})
	if count := call.saved(t); count != 1 {
		t.Fatalf("saved %d page turns, want 1", count)
	}
	if err := sqlc.New(call.tx).DeleteRecordingPresentedFiles(ctx, cleanupUUID(call.RecordingID)); err != nil {
		t.Fatal(err)
	}
	if count := call.saved(t); count != 0 {
		t.Fatalf("%d page turns left, want none", count)
	}
}
