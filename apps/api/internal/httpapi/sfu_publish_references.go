package httpapi

import (
	"fmt"
	"slices"
	"strings"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/mediapublications"
)

// attachPublishedReferences stamps each answered local track with the publication it was recorded as, and fails
// with every published track the plane did not answer.
func attachPublishedReferences(response *mediaplane.TracksResponse, references []mediapublications.PublishedReference) error {
	byMID := make(map[string]mediapublications.PublishedReference, len(references))
	for _, reference := range references {
		if _, duplicate := byMID[reference.MID]; duplicate {
			return mediapublications.ErrInvalidPublication
		}
		byMID[reference.MID] = reference
	}
	for index := range response.Tracks {
		track := &response.Tracks[index]
		reference, ok := byMID[track.Mid]
		if !ok {
			continue
		}
		if track.TrackName != reference.TrackName {
			return fmt.Errorf("%w: mid %s answered as track %q, published as %q", mediaplane.ErrProviderFailed, track.Mid, track.TrackName, reference.TrackName)
		}
		track.Location = "local"
		track.Source = reference.Source
		track.PublicationID = reference.PublicationID
		delete(byMID, track.Mid)
	}
	if len(byMID) != 0 {
		return unansweredPublications(response.TrackErrors, byMID)
	}
	return nil
}

// unansweredPublications names each published track the plane did not answer, with the code it refused it with.
func unansweredPublications(refusals []mediaplane.TrackError, unanswered map[string]mediapublications.PublishedReference) error {
	codes := make(map[string]string, len(refusals))
	for _, refusal := range refusals {
		codes[refusal.TrackName] = refusal.Code
	}
	details := make([]string, 0, len(unanswered))
	for mid, reference := range unanswered {
		code := codes[reference.TrackName]
		if code == "" {
			code = "unanswered"
		}
		details = append(details, fmt.Sprintf("%s mid %s: %s", reference.Source, mid, code))
	}
	slices.Sort(details)
	return fmt.Errorf("%w: plane refused %s", mediaplane.ErrProviderFailed, strings.Join(details, ", "))
}
