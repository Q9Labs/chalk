package recordingdecode

import (
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
)

// presentedSource is the presentation source that covers a recorded track. The presentation names a source by the
// first plan revision that held it. The recorder reads only the newest plan, so when two revisions land together it
// names the track by the second. The track was in the plan at that revision, so its source is the last one of the
// same track that started at or before it in the same capture epoch.
func presentedSource(catalog map[sourceIdentity]recordingpresentation.MediaSource, track recordingbundle.TrackIdentity) (recordingpresentation.MediaSource, bool) {
	if source, exact := catalog[sourceIdentity{trackID: track.TrackID, epoch: track.Epoch}]; exact {
		return source, true
	}
	var covering recordingpresentation.MediaSource
	found := false
	for identity, source := range catalog {
		if identity.trackID == track.TrackID && identity.epoch <= track.Epoch && recordingbundle.SameCaptureEpoch(identity.epoch, track.Epoch) &&
			(!found || source.Epoch > covering.Epoch) {
			covering, found = source, true
		}
	}
	return covering, found
}
