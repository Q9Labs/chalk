package httpapi

import (
	"errors"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/mediapublications"
)

// Episode 1b3b3f89 failed three Firefox joins with 503 "media provider failed" and no log of what the SFU refused.
func TestARefusedPublishNamesTheTrackAndTheRefusal(t *testing.T) {
	response := mediaplane.TracksResponse{
		Tracks:      []mediaplane.Track{{Location: "local", Mid: "1", TrackName: "mic"}},
		TrackErrors: []mediaplane.TrackError{{TrackName: "cam", Code: "invalid_track"}},
	}
	err := attachPublishedReferences(&response, []mediapublications.PublishedReference{
		{Source: mediaplane.SourceMicrophone, MID: "1", TrackName: "mic", PublicationID: "p1"},
		{Source: mediaplane.SourceCamera, MID: "2", TrackName: "cam", PublicationID: "p2"},
	})
	if !errors.Is(err, mediaplane.ErrProviderFailed) || !strings.Contains(err.Error(), "camera mid 2: invalid_track") {
		t.Fatalf("error = %v, want a provider failure naming the refused camera", err)
	}
}
