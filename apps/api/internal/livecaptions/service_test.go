package livecaptions

import (
	"context"
	"errors"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/mediapublications"
	"github.com/q9labs/chalk/apps/api/internal/provideroperations"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type publicationList []provideroperations.Publication

func (l publicationList) Latest(context.Context, utilities.ID, utilities.ID) (mediapublications.Snapshot, error) {
	return mediapublications.Snapshot{Publications: l}, nil
}

func newID(t *testing.T) utilities.ID {
	t.Helper()
	id, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func TestCaptionsStayOffOutsideListedSpaces(t *testing.T) {
	tenant, space, episode, worker := newID(t), newID(t), newID(t), newID(t)
	for name, service := range map[string]*Service{"no setting": nil, "nothing listed": New(nil, nil), "another Space listed": New([]utilities.ID{newID(t)}, nil)} {
		if _, err := service.Watch(tenant, space, episode, worker, Urdu); !errors.Is(err, ErrOff) {
			t.Errorf("%s: watch error = %v, want ErrOff", name, err)
		}
	}
}

func TestOnlyWatchedCallsAreWork(t *testing.T) {
	tenant, space, episode, worker, speaker := newID(t), newID(t), newID(t), newID(t), newID(t)
	service := New([]utilities.ID{space}, publicationList{
		{ParticipantID: speaker, Source: mediaplane.SourceMicrophone, Enabled: true, PublicationID: "connection|mic"},
		{ParticipantID: speaker, Source: mediaplane.SourceCamera, Enabled: true, PublicationID: "connection|camera"},
	})
	work := func(worker utilities.ID) []Call {
		t.Helper()
		calls, err := service.Work(t.Context(), worker)
		if err != nil {
			t.Fatal(err)
		}
		return calls
	}
	if calls := work(worker); len(calls) != 0 {
		t.Fatalf("work with no viewer = %v, want none", calls)
	}
	first, err := service.Watch(tenant, space, episode, worker, Urdu)
	if err != nil {
		t.Fatal(err)
	}
	second, err := service.Watch(tenant, space, episode, worker, Original)
	if err != nil {
		t.Fatal(err)
	}
	calls := work(worker)
	if len(calls) != 1 || len(calls[0].Languages) != 2 {
		t.Fatalf("work = %+v, want one call in two languages", calls)
	}
	if want := (Microphone{ParticipantID: speaker, Owner: "connection", Track: "mic"}); len(calls[0].Microphones) != 1 || calls[0].Microphones[0] != want {
		t.Fatalf("microphones = %+v, want only %+v", calls[0].Microphones, want)
	}
	if calls := work(newID(t)); len(calls) != 0 {
		t.Fatalf("work for a worker on another node = %v, want none", calls)
	}
	first.Close()
	second.Close()
	second.Close()
	if calls := work(worker); len(calls) != 0 {
		t.Fatalf("work after every viewer left = %v, want none", calls)
	}
}

func TestEachViewerReadsItsOwnLanguage(t *testing.T) {
	tenant, space, episode, worker := newID(t), newID(t), newID(t), newID(t)
	service := New([]utilities.ID{space}, publicationList{})
	urdu, err := service.Watch(tenant, space, episode, worker, Urdu)
	if err != nil {
		t.Fatal(err)
	}
	original, err := service.Watch(tenant, space, episode, worker, Original)
	if err != nil {
		t.Fatal(err)
	}
	update := Update{EpisodeID: episode, Lines: []Line{{ID: "1", Language: Original, Text: "Good morning"}, {ID: "1", Language: Urdu, Text: "صبح بخیر"}}}
	if err := service.Publish(newID(t), update); !errors.Is(err, ErrUnknownCall) {
		t.Fatalf("publish from a worker on another node: %v, want ErrUnknownCall", err)
	}
	if err := service.Publish(worker, update); err != nil {
		t.Fatal(err)
	}
	if got := <-urdu.Updates; len(got.Lines) != 1 || got.Lines[0].Text != "صبح بخیر" {
		t.Errorf("Urdu viewer read %+v", got.Lines)
	}
	if got := <-original.Updates; len(got.Lines) != 1 || got.Lines[0].Text != "Good morning" {
		t.Errorf("original viewer read %+v", got.Lines)
	}
	if err := service.Publish(worker, Update{EpisodeID: episode, Unavailable: true}); err != nil {
		t.Fatal(err)
	}
	if got := <-urdu.Updates; !got.Unavailable {
		t.Error("viewer was not told that captions are unavailable")
	}
}

func TestSlowViewerIsClosedAndTheOthersReadOn(t *testing.T) {
	tenant, space, episode, worker := newID(t), newID(t), newID(t), newID(t)
	service := New([]utilities.ID{space}, publicationList{})
	slow, err := service.Watch(tenant, space, episode, worker, Original)
	if err != nil {
		t.Fatal(err)
	}
	quick, err := service.Watch(tenant, space, episode, worker, Original)
	if err != nil {
		t.Fatal(err)
	}
	for range viewerBacklog + 1 {
		if err := service.Publish(worker, Update{EpisodeID: episode, Lines: []Line{{ID: "1", Language: Original}}}); err != nil {
			t.Fatal(err)
		}
		<-quick.Updates
	}
	read := 0
	for range slow.Updates {
		read++
	}
	if read != viewerBacklog {
		t.Errorf("slow viewer read %d updates before its stream closed, want %d", read, viewerBacklog)
	}
}
