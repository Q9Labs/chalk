package httpapi

import (
	"context"
	"errors"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/accessgrants"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/mediapublications"
	"github.com/q9labs/chalk/apps/api/internal/provideroperations"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// subscribeCall is a call where the seat and one other Participant each publish a microphone.
type subscribeCall struct {
	SpaceService
	TenantService
	mediaplane.Plane
	mediapublications.Registry
	seat, other utilities.ID
	pulled      []mediaplane.Track
	pushed      []mediaplane.Track
}

func (c *subscribeCall) GetEpisode(context.Context, utilities.ID, utilities.ID, utilities.ID) (episodes.Episode, error) {
	return episodes.Episode{}, nil
}
func (c *subscribeCall) GetSpace(context.Context, utilities.ID, utilities.ID) (spaces.Space, error) {
	return spaces.Space{}, nil
}
func (c *subscribeCall) GetTenant(context.Context, utilities.ID) (tenants.Tenant, error) {
	return tenants.Tenant{}, nil
}
func (c *subscribeCall) ResolveEpisode(context.Context, tenants.Tenant, spaces.Space, utilities.ID) (*mediaplane.Service, error) {
	service := mediaplane.NewServiceForProvider(mediaplane.ProviderChalkSFU, c)
	return &service, nil
}
func (c *subscribeCall) Renegotiate(context.Context, mediaplane.RenegotiateRequest) error { return nil }
func (c *subscribeCall) AddTracks(_ context.Context, request mediaplane.TracksRequest) (mediaplane.TracksResponse, error) {
	return c.record(request.Tracks), nil
}
func (c *subscribeCall) UpdateTracks(_ context.Context, request mediaplane.UpdateTracksRequest) (mediaplane.TracksResponse, error) {
	return c.record(request.Tracks), nil
}
func (c *subscribeCall) record(tracks []mediaplane.Track) mediaplane.TracksResponse {
	for _, track := range tracks {
		if track.Location == "remote" {
			c.pulled = append(c.pulled, track)
		} else {
			c.pushed = append(c.pushed, track)
		}
	}
	return mediaplane.TracksResponse{Tracks: tracks}
}
func (c *subscribeCall) RecordPublishedTracks(_ context.Context, input mediapublications.RecordInput) ([]mediapublications.PublishedReference, error) {
	references := make([]mediapublications.PublishedReference, 0, len(input.Tracks))
	for _, track := range input.Tracks {
		references = append(references, mediapublications.PublishedReference{Source: track.Source, MID: track.MID, TrackName: track.TrackName, PublicationID: "seat-connection|" + track.TrackName})
	}
	return references, nil
}
func (c *subscribeCall) Latest(context.Context, utilities.ID, utilities.ID) (mediapublications.Snapshot, error) {
	return mediapublications.Snapshot{Incarnation: 1, Sequence: 2, Publications: []provideroperations.Publication{
		{ParticipantID: c.seat, Source: mediaplane.SourceMicrophone, PublicationID: "seat-connection|microphone", Enabled: true},
		{ParticipantID: c.other, Source: mediaplane.SourceMicrophone, PublicationID: "other-connection|microphone", Enabled: true},
	}}, nil
}

func TestASeatWithoutSubscribePublishesButReceivesNobody(t *testing.T) {
	tenantID, spaceID, episodeID := newTestID(t), newTestID(t), newTestID(t)
	local := mediaplane.Track{Location: "local", Mid: "0", TrackName: "microphone", Source: mediaplane.SourceMicrophone}
	remote := mediaplane.Track{Location: "remote", SessionID: "other-connection", TrackName: "microphone"}
	paused := false
	resumed := mediaplane.Track{Location: "remote", Mid: "1", SessionID: "other-connection", TrackName: "camera", Paused: &paused}
	offer := &mediaplane.SessionDescription{Type: "offer", SDP: "v=0"}

	for name, tc := range map[string]struct {
		body       sfuSignalRequest
		refused    bool
		pulled     int // by a seat that may subscribe
		pushed     int
		ownListing bool
	}{
		"publish its microphone":        {body: sfuSignalRequest{Op: sfuSignalOpTracks, SessionDescription: offer, Tracks: []mediaplane.Track{local}}, pushed: 1},
		"pull a track":                  {body: sfuSignalRequest{Op: sfuSignalOpTracks, Tracks: []mediaplane.Track{remote}}, refused: true, pulled: 1},
		"pull a track, partial":         {body: sfuSignalRequest{Op: sfuSignalOpTracks, AllowPartialRemoteTracks: true, Tracks: []mediaplane.Track{remote}}, refused: true, pulled: 1},
		"resume a video":                {body: sfuSignalRequest{Op: sfuSignalOpTracksUpdate, Tracks: []mediaplane.Track{resumed}}, refused: true, pulled: 1},
		"list the publications":         {body: sfuSignalRequest{Op: sfuSignalOpPublications}, ownListing: true},
		"pull every microphone at join": {body: sfuSignalRequest{Op: sfuSignalOpTracks, PullPublishedAudio: true}, ownListing: true, pulled: 1},
	} {
		for _, capabilities := range [][]string{{"publishAudio", "subscribe"}, {"publishAudio"}, nil} {
			role := accessgrants.Role{Capabilities: capabilities, SubscribeChanges: 3}
			call := &subscribeCall{seat: newTestID(t), other: newTestID(t)}
			subject := accessgrants.Subject{TenantID: tenantID, SpaceID: spaceID, EpisodeID: episodeID, ParticipantID: call.seat, ParticipantGeneration: 1, Provider: accessgrants.ProviderChalkSFU, ConnectionID: "seat-connection"}
			ctx := accessgrants.WithRole(accessgrants.WithSubject(context.Background(), subject), role)
			tc.body.ConnectionID = subject.ConnectionID

			response, err := signalSFU(ctx, sfuSignalEndpointRequest{TenantID: tenantID, SpaceID: spaceID, EpisodeID: episodeID, ParticipantID: call.seat, Body: tc.body}, call, call, call, call, call)

			wantPulled, wantListed := tc.pulled, 2
			if !role.CanSubscribe() {
				wantPulled, wantListed = 0, 1
				if refused := errors.Is(err, apiErrorParticipantCapabilityDenied); refused != tc.refused {
					t.Errorf("%s with %v: error %v, want refused %v", name, capabilities, err, tc.refused)
				}
			} else if err != nil {
				t.Errorf("%s with %v: %v", name, capabilities, err)
			}
			if len(call.pulled) != wantPulled || len(call.pushed) != tc.pushed {
				t.Errorf("%s with %v: pulled %v and pushed %v, want %d and %d", name, capabilities, call.pulled, call.pushed, wantPulled, tc.pushed)
			}
			if tc.ownListing {
				list := publicationList(t, response)
				listed := list.Publications
				// Three role changes moved the registry's sequence 2 on, so an SDK takes the list that changed with them.
				if list.Sequence != 5 {
					t.Errorf("%s with %v: sequence %d, want 5", name, capabilities, list.Sequence)
				}
				// Its own publication must stay listed: an SDK publishes again whatever is missing.
				if len(listed) != wantListed || listed[0].ParticipantID != call.seat.String() {
					t.Errorf("%s with %v: listed %v, want %d with its own first", name, capabilities, listed, wantListed)
				}
			}
		}
	}
}

func publicationList(t *testing.T, response any) mediaplane.PublicationList {
	t.Helper()
	switch answer := response.(type) {
	case mediaplane.PublicationList:
		return answer
	case mediaplane.TracksResponse:
		return *answer.Publications
	default:
		t.Fatalf("response %T lists no publications", response)
		return mediaplane.PublicationList{}
	}
}
