package livecaptions

import (
	"context"
	"fmt"
	"slices"
	"sync"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/mediapublications"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// viewerBacklog is how many updates a slow viewer may fall behind before its
// stream ends. The browser then opens a new one and reads on from the present.
const viewerBacklog = 64

type publications interface {
	Latest(ctx context.Context, tenantID, episodeID utilities.ID) (mediapublications.Snapshot, error)
}

// Service holds the open viewers in memory. The worker must therefore reach the
// same API process as the viewers.
type Service struct {
	spaces       map[utilities.ID]struct{}
	publications publications

	mu    sync.Mutex
	calls map[utilities.ID]*call
}

type call struct {
	tenantID utilities.ID
	workerID utilities.ID
	viewers  map[*Viewer]struct{}
}

// Viewer is one open caption stream. Updates closes when the viewer falls behind.
type Viewer struct {
	Updates  <-chan Update
	updates  chan Update
	language Language
	close    func()
}

func (v *Viewer) Close() { v.close() }

// New allows captions only in the listed Spaces. An empty list allows none.
func New(spaceIDs []utilities.ID, publications publications) *Service {
	spaces := make(map[utilities.ID]struct{}, len(spaceIDs))
	for _, id := range spaceIDs {
		spaces[id] = struct{}{}
	}
	return &Service{spaces: spaces, publications: publications, calls: map[utilities.ID]*call{}}
}

func (s *Service) Allows(spaceID utilities.ID) bool {
	if s == nil {
		return false
	}
	_, ok := s.spaces[spaceID]
	return ok
}

// Watch opens a caption stream. workerID is the worker beside the SFU node that carries the call now.
func (s *Service) Watch(tenantID, spaceID, episodeID, workerID utilities.ID, language Language) (*Viewer, error) {
	if !s.Allows(spaceID) {
		return nil, ErrOff
	}
	updates := make(chan Update, viewerBacklog)
	viewer := &Viewer{Updates: updates, updates: updates, language: language}
	viewer.close = func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.drop(episodeID, viewer)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	watched := s.calls[episodeID]
	if watched == nil {
		watched = &call{tenantID: tenantID, viewers: map[*Viewer]struct{}{}}
		s.calls[episodeID] = watched
	}
	watched.workerID = workerID
	watched.viewers[viewer] = struct{}{}
	return viewer, nil
}

func (s *Service) drop(episodeID utilities.ID, viewer *Viewer) {
	watched := s.calls[episodeID]
	if watched == nil {
		return
	}
	if _, open := watched.viewers[viewer]; !open {
		return
	}
	delete(watched.viewers, viewer)
	close(viewer.updates)
	if len(watched.viewers) == 0 {
		delete(s.calls, episodeID)
	}
}

// Work lists the calls this worker should caption. A call without a viewer is
// not listed, so nobody pays for captions that nobody reads.
func (s *Service) Work(ctx context.Context, workerID utilities.ID) ([]Call, error) {
	calls := s.watched(workerID)
	for i := range calls {
		snapshot, err := s.publications.Latest(ctx, calls[i].TenantID, calls[i].EpisodeID)
		if err != nil {
			return nil, fmt.Errorf("list microphones to caption: %w", err)
		}
		if calls[i].Microphones, err = microphones(snapshot); err != nil {
			return nil, err
		}
	}
	return calls, nil
}

func (s *Service) watched(workerID utilities.ID) []Call {
	s.mu.Lock()
	defer s.mu.Unlock()
	calls := []Call{}
	for episodeID, watched := range s.calls {
		if watched.workerID != workerID {
			continue
		}
		next := Call{TenantID: watched.tenantID, EpisodeID: episodeID}
		for viewer := range watched.viewers {
			if !slices.Contains(next.Languages, viewer.language) {
				next.Languages = append(next.Languages, viewer.language)
			}
		}
		slices.Sort(next.Languages)
		calls = append(calls, next)
	}
	return calls
}

func microphones(snapshot mediapublications.Snapshot) ([]Microphone, error) {
	found := []Microphone{}
	for _, publication := range snapshot.Listed() {
		if publication.Source != mediaplane.SourceMicrophone {
			continue
		}
		reference, err := mediapublications.ParseReference(publication.PublicationID)
		if err != nil {
			return nil, fmt.Errorf("read microphone reference: %w", err)
		}
		found = append(found, Microphone{ParticipantID: publication.ParticipantID, Owner: reference.ConnectionID, Track: reference.TrackName})
	}
	return found, nil
}

// Publish hands each viewer the lines in its language.
func (s *Service) Publish(workerID utilities.ID, update Update) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	watched := s.calls[update.EpisodeID]
	if watched == nil || watched.workerID != workerID {
		return ErrUnknownCall
	}
	for viewer := range watched.viewers {
		own := Update{EpisodeID: update.EpisodeID, Unavailable: update.Unavailable}
		for _, line := range update.Lines {
			if line.Language == viewer.language {
				own.Lines = append(own.Lines, line)
			}
		}
		if len(own.Lines) == 0 && !own.Unavailable {
			continue
		}
		select {
		case viewer.updates <- own:
		default:
			s.drop(update.EpisodeID, viewer)
		}
	}
	return nil
}
