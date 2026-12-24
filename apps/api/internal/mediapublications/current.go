package mediapublications

import (
	"context"
	"errors"
	"fmt"

	"github.com/q9labs/chalk/apps/api/internal/provideroperations"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func (s Service) latest(ctx context.Context, tenantID, episodeID utilities.ID) (*provideroperations.Observation, error) {
	latest, err := s.repository.LatestObservation(ctx, tenantID, episodeID)
	if errors.Is(err, provideroperations.ErrObservationNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read latest media publication observation: %w", err)
	}
	return &latest, nil
}

// appendCurrent writes the next observation without the publications it no longer needs, and returns the ones it kept.
func (s Service) appendCurrent(ctx context.Context, next provideroperations.ObservationInput) ([]provideroperations.Publication, error) {
	kept, err := s.current(ctx, next.TenantID, next.EpisodeID, next.Publications)
	if err != nil {
		return nil, err
	}
	next.Publications = kept
	_, err = s.repository.AppendObservation(ctx, next)
	return kept, err
}

// current returns the publications the next observation keeps: a closed one goes at once, and a person's go once they
// have left and their removal has succeeded, because until then the removal reads this list for the tracks it must close.
//
// Nothing else needs them after that. The end of an Episode ends every session on its Chalk SFU node without reading the
// list, no other provider is executed any more, and every reader takes a missing publication as a closed one.
func (s Service) current(ctx context.Context, tenantID, episodeID utilities.ID, publications []provideroperations.Publication) ([]provideroperations.Publication, error) {
	kept := make([]provideroperations.Publication, 0, len(publications))
	seen := make(map[utilities.ID]struct{}, len(publications))
	owners := make([]utilities.ID, 0, len(publications))
	for _, publication := range publications {
		if publication.PublicationID == "" {
			continue
		}
		kept = append(kept, publication)
		if _, exists := seen[publication.ParticipantID]; !exists {
			seen[publication.ParticipantID] = struct{}{}
			owners = append(owners, publication.ParticipantID)
		}
	}
	if len(owners) == 0 {
		return kept, nil
	}
	settled, err := s.repository.SettledPublicationOwners(ctx, tenantID, episodeID, owners)
	if err != nil {
		return nil, fmt.Errorf("list settled media publication owners: %w", err)
	}
	if len(settled) == 0 {
		return kept, nil
	}
	gone := make(map[utilities.ID]struct{}, len(settled))
	for _, owner := range settled {
		gone[owner] = struct{}{}
	}
	present := kept[:0]
	for _, publication := range kept {
		if _, left := gone[publication.ParticipantID]; !left {
			present = append(present, publication)
		}
	}
	return present, nil
}
