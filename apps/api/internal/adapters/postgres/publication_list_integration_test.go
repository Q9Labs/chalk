package postgres_test

import (
	"bytes"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/provideroperations"
)

// 150 people pass through one class, 60 at a time, all with a microphone and a camera on. Half of them close the tab,
// so their tracks are gone before their removal runs and no close is ever recorded.
func TestALongClassKeepsPublishingWhilePeopleComeAndGo(t *testing.T) {
	class := newPublicationClass(t)
	present := make([]*classPerson, 0, 60)
	for arrival := range 150 {
		if len(present) == 60 {
			leaver := present[0]
			present = present[1:]
			if arrival%2 == 0 {
				class.node.drop(leaver)
			}
			class.leave(leaver)
			class.remove(leaver, class.nextRevision())
		}
		person := class.join()
		class.publish(person, mediaplane.SourceMicrophone, mediaplane.SourceCamera)
		present = append(present, person)
	}

	list := class.latest()
	if len(list) != 120 {
		t.Fatalf("the list holds %d publications, want the 120 of the 60 people in the class", len(list))
	}
	for _, person := range present {
		if live := class.live(person); live != 2 {
			t.Fatalf("somebody in the class has %d live publications, want 2", live)
		}
	}
	class.endEpisode()
	if open := class.node.openTracks(); len(open) != 0 {
		t.Fatalf("the end of the class left %d tracks open", len(open))
	}
}

// The class the list must always hold: everybody with a microphone and a camera, and one shared tab with its sound.
func TestTheListHoldsAHundredPeopleWithEverythingOn(t *testing.T) {
	class := newPublicationClass(t)
	for arrival := range 100 {
		person := class.join()
		class.publish(person, mediaplane.SourceMicrophone, mediaplane.SourceCamera)
		if arrival == 0 {
			class.publish(person, mediaplane.SourceScreen, mediaplane.SourceScreenAudio)
		}
		if arrival == 59 || arrival == 99 {
			t.Logf("%d people take %d bytes", arrival+1, class.storedBytes())
		}
	}
	if list := class.latest(); len(list) != 202 {
		t.Fatalf("the list holds %d publications, want 202", len(list))
	}
}

// Sync marks somebody left before it asks for their removal, so others publish in between. The removal still has to
// find their tracks, with a control revision and without one.
func TestARemovalClosesEveryTrackOfSomebodyWhoLeftBeforeItRan(t *testing.T) {
	for name, revision := range map[string]int64{"with a control revision": 1, "without a control revision": 0} {
		t.Run(name, func(t *testing.T) {
			class := newPublicationClass(t)
			leaver, stayer := class.join(), class.join()
			class.publish(leaver, mediaplane.SourceMicrophone, mediaplane.SourceCamera)
			class.leave(leaver)
			class.publish(stayer, mediaplane.SourceMicrophone)
			class.publish(stayer, mediaplane.SourceCamera)
			if kept := class.entries(leaver); kept != 2 {
				t.Fatalf("the list holds %d publications of somebody whose removal has not run, want 2", kept)
			}

			class.remove(leaver, revision)
			if open := class.node.openTracks(); !slices.Equal(open, class.tracksOf(stayer)) {
				t.Fatalf("open tracks after the removal: %v, want only those of the person who stayed: %v", open, class.tracksOf(stayer))
			}
			class.publish(stayer, mediaplane.SourceScreen)
			if kept := class.entries(leaver); kept != 0 {
				t.Fatalf("the list still holds %d publications of somebody whose removal is done", kept)
			}
		})
	}
}

// A removal that never succeeded keeps its publications in the list, and the end of the class closes them.
func TestTheEndOfAClassClosesTracksARemovalLeftOpen(t *testing.T) {
	class := newPublicationClass(t)
	leaver, stayer := class.join(), class.join()
	class.publish(leaver, mediaplane.SourceMicrophone, mediaplane.SourceCamera)
	class.leave(leaver)
	class.failRemoval(leaver)
	class.publish(stayer, mediaplane.SourceMicrophone)
	if kept := class.entries(leaver); kept != 2 {
		t.Fatalf("the list holds %d publications of somebody whose removal failed, want 2", kept)
	}
	class.endEpisode()
	if open := class.node.openTracks(); len(open) != 0 {
		t.Fatalf("the end of the class left tracks open: %v", open)
	}
}

// A host's removal that failed leaves the person in the class. When they leave later, that removal is the one that counts.
func TestAnEarlierFailedRemovalDoesNotKeepSomebodyInTheList(t *testing.T) {
	class := newPublicationClass(t)
	leaver, stayer := class.join(), class.join()
	class.publish(leaver, mediaplane.SourceMicrophone)
	class.queueRemoval(leaver)
	class.failRemoval(leaver)
	class.leave(leaver)
	class.remove(leaver, class.nextRevision())
	class.publish(stayer, mediaplane.SourceMicrophone)
	if kept := class.entries(leaver); kept != 0 {
		t.Fatalf("the list still holds %d publications of somebody whose removal is done", kept)
	}
}

// The log leaves out what the database itself says, so the error has to name the reason.
func TestAListThatIsTooLongIsRefusedByName(t *testing.T) {
	class := newPublicationClass(t)
	publications := make([]provideroperations.Publication, 0, 200)
	for range 200 {
		publications = append(publications, provideroperations.Publication{ParticipantID: newCapturePlanWakeID(t), Source: mediaplane.SourceMicrophone, Enabled: true, PublicationID: strings.Repeat("p", 256)})
	}
	_, err := postgres.NewProviderOperationRepositoryWithPool(class.pool).AppendObservation(t.Context(), provideroperations.ObservationInput{
		TenantID: class.tenantID, EpisodeID: class.episodeID, Incarnation: 1, Sequence: 1, Publications: publications,
	})
	if !errors.Is(err, provideroperations.ErrObservationTooLarge) {
		t.Fatalf("a list over the limit got %v, want %v", err, provideroperations.ErrObservationTooLarge)
	}
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	defer slog.SetDefault(previous)
	observability.LogHTTPError(t.Context(), "POST", "/publish", "internal.error", fmt.Errorf("append media publication observation: %w", err))
	if want := "the list of microphones and cameras is full: 200 entries"; !strings.Contains(logs.String(), want) {
		t.Fatalf("the log does not say %q: %s", want, logs.String())
	}
}

func TestAMicrophoneMutedInPlaceStaysWhileOthersLeave(t *testing.T) {
	class := newPublicationClass(t)
	muted, leaver := class.join(), class.join()
	class.publish(muted, mediaplane.SourceMicrophone, mediaplane.SourceCamera)
	class.publish(leaver, mediaplane.SourceMicrophone)
	for _, source := range []mediaplane.PublicationSource{mediaplane.SourceMicrophone, mediaplane.SourceCamera} {
		class.setAvailable(muted, source, false)
	}
	class.leave(leaver)
	class.remove(leaver, class.nextRevision())
	class.publish(class.join(), mediaplane.SourceMicrophone)

	if kept := class.entries(muted); kept != 2 {
		t.Fatalf("the list holds %d publications of the muted person, want both", kept)
	}
	class.setAvailable(muted, mediaplane.SourceMicrophone, true)
	if live := class.live(muted); live != 1 {
		t.Fatalf("%d live publications after the unmute, want the microphone", live)
	}
}

// Somebody who comes back is a new Participant, so they publish next to what is left of their first visit.
func TestSomebodyWhoComesBackGetsTheirOwnEntry(t *testing.T) {
	class := newPublicationClass(t)
	first, again := class.join(), class.join()
	class.publish(first, mediaplane.SourceMicrophone)
	class.leave(first)
	class.publish(again, mediaplane.SourceMicrophone)
	if class.entries(first) != 1 || class.live(again) != 1 {
		t.Fatalf("first visit has %d entries, second %d live, want 1 and 1", class.entries(first), class.live(again))
	}
	class.remove(first, class.nextRevision())
	class.publish(again, mediaplane.SourceCamera)
	if class.entries(first) != 0 || class.live(again) != 2 {
		t.Fatalf("first visit has %d entries, second %d live, want 0 and 2", class.entries(first), class.live(again))
	}
}

// The recorder's plan names the same tracks whether or not the list still holds people who left.
func TestTheRecordersPlanIsTheSameWithoutThePeopleWhoLeft(t *testing.T) {
	pool, input, teacher, publication := capturePlanReadFixture(t)
	class := adoptPublicationClass(t, pool, input.TenantID, input.SpaceID, input.EpisodeID)
	class.exec(`update participants set media_connection_id = 'publisher', media_connection_generation = 1 where id = $1`, teacher.Bytes())
	class.exec(`insert into provider_operation_observation_heads (tenant_id, episode_id, incarnation, sequence) values ($1, $2, 1, 1)`, input.TenantID.Bytes(), input.EpisodeID.Bytes())
	gone := class.join()
	class.publish(gone, mediaplane.SourceMicrophone, mediaplane.SourceCamera)
	class.leave(gone)
	class.settleRemoval(gone)

	tracks := func() []captureplan.TrackSnapshot {
		t.Helper()
		plan, err := capturePlans(pool).Reconcile(t.Context(), input)
		if err != nil {
			t.Fatal(err)
		}
		return plan.Tracks()
	}
	before := tracks()
	if class.entries(gone) != 2 || len(before) != 1 {
		t.Fatalf("before the next write the list holds %d entries of the leaver and the plan %d tracks, want 2 and 1", class.entries(gone), len(before))
	}
	if _, err := class.service.Latest(t.Context(), input.TenantID, input.EpisodeID); err != nil {
		t.Fatal(err)
	}
	if class.entries(gone) != 0 {
		t.Fatal("the next write kept the person who left")
	}
	if after := tracks(); !slices.Equal(before, after) {
		t.Fatalf("the plan changed from %v to %v", before, after)
	}
	if list := class.latest(); len(list) != 1 || list[0].PublicationID != publication {
		t.Fatalf("the list is %v, want only the teacher's microphone", list)
	}
}

func TestACloseOfAPublicationThatIsGoneIsAlreadyDone(t *testing.T) {
	class := newPublicationClass(t)
	person := class.join()
	class.publish(person, mediaplane.SourceMicrophone)
	class.publish(person, mediaplane.SourceCamera)
	closed := class.closeInput(person, mediaplane.SourceCamera)
	for range 2 {
		if err := class.service.RecordClosedPublication(t.Context(), closed); err != nil {
			t.Fatal(err)
		}
	}
	decision, err := class.service.PrepareClose(t.Context(), closed)
	if err != nil || decision.ProviderCloseRequired {
		t.Fatalf("a second close got %+v, %v, want nothing left to do", decision, err)
	}
	if list := class.latest(); len(list) != 1 || list[0].Source != mediaplane.SourceMicrophone {
		t.Fatalf("the list is %v, want only the microphone", list)
	}
}
