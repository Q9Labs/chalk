package recordercapture

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
)

// pullTestSignaling is an SFU that gives every track it is asked for a new MID.
type pullTestSignaling struct {
	mids   int
	calls  []string
	keys   []string
	refuse error                      // the next pull
	hangs  captureplane.OperationKind // until the caller gives up
}

func (s *pullTestSignaling) Execute(ctx context.Context, request capturesignaling.ExecuteRequest) (capturesignaling.Execution, error) {
	command := request.Command
	if command.Identity.Operation == s.hangs {
		<-ctx.Done()
		return capturesignaling.Execution{}, ctx.Err()
	}
	key := capturesignaling.CommandKey{SignalingHandle: command.SignalingHandle, Operation: command.Identity.Operation, PlanRevision: command.Identity.PlanRevision, IdempotencyKey: command.Identity.IdempotencyKey}
	if slices.Contains(s.keys, key.IdempotencyKey) {
		return capturesignaling.Execution{}, fmt.Errorf("the key of %s was used before", key.Operation)
	}
	s.keys = append(s.keys, key.IdempotencyKey)
	settled := captureplane.Negotiation{Requirement: captureplane.NegotiationNotRequired}
	var result capturesignaling.CommandResult
	switch input := command.Input; {
	case input.CreateCaptureConnection != nil:
		result.CreateCaptureConnection = &captureplane.CreateCaptureConnectionResult{Connection: input.CreateCaptureConnection.Metadata.Connection("connection"), Negotiation: settled}
	case input.PullCaptureTracks != nil:
		if err := s.refuse; err != nil {
			s.refuse = nil
			return capturesignaling.Execution{}, err
		}
		pull := captureplane.PullCaptureTracksResult{Connection: input.PullCaptureTracks.Metadata.Connection("connection"), Negotiation: settled}
		for _, track := range input.PullCaptureTracks.Tracks {
			s.calls = append(s.calls, "pull "+track.TrackReference.String())
			pull.Tracks = append(pull.Tracks, captureplane.PulledCaptureTrack{CaptureTrack: track, MID: captureplane.ProviderReference(fmt.Sprint(s.mids))})
			s.mids++
		}
		result.PullCaptureTracks = &pull
	case input.CloseCaptureTracks != nil:
		for _, track := range input.CloseCaptureTracks.Tracks {
			s.calls = append(s.calls, "close "+track.TrackReference.String())
		}
		result.CloseCaptureTracks = &captureplane.CloseCaptureTracksResult{Connection: input.CloseCaptureTracks.Metadata.Connection("connection"), Tracks: input.CloseCaptureTracks.Tracks, Negotiation: settled}
	}
	return capturesignaling.Execution{Key: key, Result: result}, nil
}

type pullTestPeer struct{ tapTestPeer }

func (*pullTestPeer) CreateLocalOffer(context.Context, ...captureplane.ProviderReference) (captureplane.Negotiation, error) {
	return captureplane.Negotiation{}, errors.New("no offer is expected")
}

func (*pullTestPeer) AnswerRemoteOffer(context.Context, captureplane.Negotiation) (captureplane.Description, error) {
	return captureplane.Description{}, errors.New("no answer is expected")
}

func (*pullTestPeer) ApplyRemoteAnswer(context.Context, captureplane.Negotiation) error {
	return errors.New("no answer is expected")
}

func pullTestTrack(t *testing.T, snapshot Snapshot, name captureplane.ProviderReference) captureplane.PulledCaptureTrack {
	t.Helper()
	index := slices.IndexFunc(snapshot.Tracks, func(track captureplane.PulledCaptureTrack) bool { return track.TrackReference == name })
	if index < 0 {
		t.Fatalf("%s is not pulled: %+v", name, snapshot.Tracks)
	}
	return snapshot.Tracks[index]
}

func startPullTest(t *testing.T) (*Coordinator, *pullTestSignaling, *pullTestPeer, Snapshot) {
	t.Helper()
	now := time.Now().UTC()
	authority, signaling, peer := tapTestAuthority(t, now), &pullTestSignaling{}, &pullTestPeer{}
	coordinator, err := NewCoordinator(authority, signaling, peer, Config{})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := coordinator.Bootstrap(t.Context(), tapTestPlan(t, authority, 1, now, "alice-mic", "bob-mic"))
	if err != nil {
		t.Fatal(err)
	}
	signaling.calls = nil
	return coordinator, signaling, peer, snapshot
}

func TestPullAgainTouchesOnlyTheSilentTrack(t *testing.T) {
	coordinator, signaling, peer, before := startPullTest(t)
	bob := pullTestTrack(t, before, "bob-mic")
	after, err := coordinator.PullAgain(t.Context(), []captureplane.PulledCaptureTrack{bob})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"close bob-mic", "pull bob-mic"}; !slices.Equal(signaling.calls, want) {
		t.Fatalf("the SFU was asked to %q, want %q", signaling.calls, want)
	}
	if pullTestTrack(t, after, "alice-mic") != pullTestTrack(t, before, "alice-mic") || pullTestTrack(t, after, "bob-mic").MID == bob.MID {
		t.Fatalf("pulled again: %+v, before %+v", after.Tracks, before.Tracks)
	}
	if !slices.Equal(peer.selections[len(peer.selections)-1], after.Tracks) {
		t.Fatalf("the peer expects %+v, want %+v", peer.selections[len(peer.selections)-1], after.Tracks)
	}
}

// The close went through and the new pull did not. The track keeps its old MID, so
// a plan does not pull it, and the next PullAgain gets it a new one.
func TestPullAgainRecoversFromAFailedPull(t *testing.T) {
	coordinator, signaling, _, before := startPullTest(t)
	bob := pullTestTrack(t, before, "bob-mic")
	signaling.refuse = errors.New("the SFU is busy")
	if _, err := coordinator.PullAgain(t.Context(), []captureplane.PulledCaptureTrack{bob}); err == nil {
		t.Fatal("a refused pull was not reported")
	}
	planned, err := coordinator.Reconcile(t.Context(), tapTestPlan(t, coordinator.authority, 2, time.Now().UTC(), "alice-mic", "bob-mic", "carol-mic"))
	if err != nil {
		t.Fatal(err)
	}
	if got := pullTestTrack(t, planned, "bob-mic"); got != bob {
		t.Fatalf("after a failed pull the track is %+v, want %+v", got, bob)
	}
	after, err := coordinator.PullAgain(t.Context(), []captureplane.PulledCaptureTrack{bob})
	if err != nil {
		t.Fatal(err)
	}
	if pullTestTrack(t, after, "bob-mic").MID == bob.MID {
		t.Fatal("the track was not pulled anew")
	}
	if want := []string{"close bob-mic", "pull carol-mic", "close bob-mic", "pull bob-mic"}; !slices.Equal(signaling.calls, want) {
		t.Fatalf("the SFU was asked to %q, want %q", signaling.calls, want)
	}
}

// The API never answers. PullAgain ends with its context, and the next plan is
// applied as if nothing had happened.
func TestPullAgainEndsWithItsContextWhenTheAPIHangs(t *testing.T) {
	for _, hangs := range []captureplane.OperationKind{captureplane.OperationCloseCaptureTracks, captureplane.OperationPullCaptureTracks} {
		t.Run(string(hangs), func(t *testing.T) {
			coordinator, signaling, _, before := startPullTest(t)
			signaling.hangs = hangs
			ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
			defer cancel()
			if _, err := coordinator.PullAgain(ctx, []captureplane.PulledCaptureTrack{pullTestTrack(t, before, "bob-mic")}); !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("PullAgain ended with %v, want the deadline", err)
			}
			signaling.hangs, signaling.calls = "", nil
			after, err := coordinator.Reconcile(t.Context(), tapTestPlan(t, coordinator.authority, 2, time.Now().UTC(), "alice-mic", "bob-mic", "carol-mic"))
			if err != nil {
				t.Fatal(err)
			}
			pullTestTrack(t, after, "carol-mic")
			if want := []string{"pull carol-mic"}; !slices.Equal(signaling.calls, want) {
				t.Fatalf("the SFU was asked to %q, want %q", signaling.calls, want)
			}
		})
	}
}

// A connection keeps a media section for every track it ever carried, so a silent
// track must leave room for the people who still join.
func TestPullAgainLeavesRoomOnTheConnection(t *testing.T) {
	coordinator, signaling, _, snapshot := startPullTest(t)
	for range maxPullsAgain + 10 {
		var err error
		if snapshot, err = coordinator.PullAgain(t.Context(), []captureplane.PulledCaptureTrack{pullTestTrack(t, snapshot, "bob-mic")}); err != nil {
			t.Fatal(err)
		}
	}
	if len(signaling.calls) != 2*maxPullsAgain {
		t.Fatalf("a silent track was pulled again %d times, want at most %d", len(signaling.calls)/2, maxPullsAgain)
	}
	pullTestTrack(t, snapshot, "bob-mic")
}

func TestTapPullAgainSelectsTheSilentTrackAnew(t *testing.T) {
	now := time.Now().UTC()
	authority, peer := tapTestAuthority(t, now), &tapTestPeer{}
	coordinator, err := NewTapCoordinator(authority, peer, Config{})
	if err != nil {
		t.Fatal(err)
	}
	before, err := coordinator.Bootstrap(t.Context(), tapTestPlan(t, authority, 1, now, "alice-mic", "bob-mic"))
	if err != nil {
		t.Fatal(err)
	}
	bob := pullTestTrack(t, before, "bob-mic")
	after, err := coordinator.PullAgain(t.Context(), []captureplane.PulledCaptureTrack{bob})
	if err != nil {
		t.Fatal(err)
	}
	if pullTestTrack(t, after, "alice-mic") != pullTestTrack(t, before, "alice-mic") || pullTestTrack(t, after, "bob-mic").MID == bob.MID {
		t.Fatalf("selected again: %+v, before %+v", after.Tracks, before.Tracks)
	}
	if !slices.Equal(peer.selections[len(peer.selections)-1], after.Tracks) {
		t.Fatalf("the peer expects %+v, want %+v", peer.selections[len(peer.selections)-1], after.Tracks)
	}
}
