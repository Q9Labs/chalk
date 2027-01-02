package httpapi

import (
	"context"
	"slices"

	"github.com/q9labs/chalk/apps/api/internal/accessgrants"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/mediapublications"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// requireSubscribe refuses other Participants' tracks to a seat whose role does not allow it to see and hear them.
// The seat's own tracks pass.
func requireSubscribe(ctx context.Context, tracks []mediaplane.Track) error {
	remote := slices.ContainsFunc(tracks, func(track mediaplane.Track) bool { return track.Location != "local" })
	if remote && !accessgrants.RoleFromContext(ctx).CanSubscribe() {
		return apiErrorParticipantCapabilityDenied
	}
	return nil
}

// listPublications lists what the seat may receive. A seat without subscribe still sees its own publications: an SDK
// publishes again whatever it finds missing from this list.
func listPublications(ctx context.Context, publications mediapublications.Registry, tenantID, episodeID, participantID utilities.ID) (mediaplane.PublicationList, error) {
	if publications == nil {
		return mediaplane.PublicationList{}, mediapublications.ErrUnavailable
	}
	snapshot, err := publications.Latest(ctx, tenantID, episodeID)
	if err != nil {
		return mediaplane.PublicationList{}, err
	}
	role := accessgrants.RoleFromContext(ctx)
	// A seat that gains or loses subscribe gets a different list, and an SDK only takes a different list under a higher sequence.
	list := mediaplane.PublicationList{Incarnation: snapshot.Incarnation, Sequence: snapshot.Sequence + role.SubscribeChanges, Publications: make([]mediaplane.ListedPublication, 0, len(snapshot.Publications))}
	canSubscribe := role.CanSubscribe()
	for _, publication := range snapshot.Listed() {
		if !canSubscribe && publication.ParticipantID != participantID {
			continue
		}
		list.Publications = append(list.Publications, mediaplane.ListedPublication{ParticipantID: publication.ParticipantID.String(), Source: publication.Source, PublicationID: publication.PublicationID, Paused: !publication.Enabled})
	}
	return list, nil
}
