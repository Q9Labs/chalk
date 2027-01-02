package postgres_test

import (
	"context"
	"fmt"
	"slices"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/provideroperations"
)

// A host gives somebody a role without subscribe. The node closes all they receive, also past one request's track limit,
// and nothing they publish. Somebody who may subscribe again by the time the operation runs keeps what they receive.
func TestLosingSubscribeClosesOnlyWhatTheSeatReceives(t *testing.T) {
	class := newPublicationClass(t)
	class.node.received = map[string][]string{}
	receive := func(capabilities string) *classPerson {
		person := class.join()
		class.publish(person, mediaplane.SourceMicrophone)
		class.exec(`update participants set capabilities = $2::text[] where id = $1`, person.id.Bytes(), capabilities)
		for mid := range mediaplane.MaxTracksPerRequest + 4 {
			class.node.received[person.connectionID] = append(class.node.received[person.connectionID], fmt.Sprint(mid+10))
		}
		return person
	}
	demoted, restored, rejoined := receive("{publishAudio}"), receive("{publishAudio,subscribe}"), receive("{publishAudio}")
	class.exec(`update participants set generation = 2, media_connection_generation = 2 where id = $1`, rejoined.id.Bytes())

	for _, person := range []*classPerson{demoted, restored, rejoined} {
		class.execute(provideroperations.OperationInput{Effect: provideroperations.EffectCloseSubscriptions, ParticipantID: person.id, ParticipantGeneration: 1})
	}

	if left := class.node.received[demoted.connectionID]; len(left) != 0 {
		t.Errorf("the demoted seat still receives %v", left)
	}
	for name, person := range map[string]*classPerson{"a seat that got subscribe back": restored, "a seat that joined again": rejoined} {
		if left := len(class.node.received[person.connectionID]); left != mediaplane.MaxTracksPerRequest+4 {
			t.Errorf("%s receives %d tracks, want all of them", name, left)
		}
	}
	if open := class.node.openTracks(); len(open) != 3 {
		t.Errorf("open publications %v, want the three microphones", open)
	}
}

func (n *classNode) InspectSession(_ context.Context, request mediaplane.InspectSessionRequest) (mediaplane.SessionState, error) {
	state := mediaplane.SessionState{Found: true}
	for track := range n.open {
		if track.ConnectionID == request.ConnectionID {
			state.Tracks = append(state.Tracks, mediaplane.SessionTrack{Location: "local", Mid: track.MID, Active: true})
		}
	}
	for _, mid := range n.received[request.ConnectionID] {
		state.Tracks = append(state.Tracks, mediaplane.SessionTrack{Location: "remote", Mid: mid, Active: true})
	}
	return state, nil
}

func (n *classNode) closeReceived(request mediaplane.CloseTracksRequest) (mediaplane.CloseTracksResponse, error) {
	if len(request.Tracks) > mediaplane.MaxTracksPerRequest {
		return mediaplane.CloseTracksResponse{}, mediaplane.ErrInvalidSignalRequest
	}
	n.received[request.ConnectionID] = slices.DeleteFunc(n.received[request.ConnectionID], func(mid string) bool {
		return slices.ContainsFunc(request.Tracks, func(track mediaplane.CloseTrack) bool { return track.Mid == mid })
	})
	return mediaplane.CloseTracksResponse{Tracks: request.Tracks}, nil
}

func (n *classNode) openTracks() []string {
	tracks := []string{}
	for track := range n.open {
		tracks = append(tracks, track.ConnectionID+"/"+track.MID)
	}
	slices.Sort(tracks)
	return tracks
}
