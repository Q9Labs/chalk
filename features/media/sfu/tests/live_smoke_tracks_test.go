package tests

import (
	"encoding/json"
	"os"
	"testing"
)

// publishListed publishes the Participant's tracks and, when SFU_LIVE_TRACKS names a file, appends them to it, one JSON
// object per line, so a capture tap reader in another process (the colocated capture measurement in
// apps/api/internal/recorderworker) can select them.
func (p *participant) publishListed(t *testing.T, svc *service, what publishing) {
	t.Helper()
	p.publish(t, svc, what)
	path := os.Getenv("SFU_LIVE_TRACKS")
	if path == "" {
		return
	}
	type liveTrack struct{ Tenant, Episode, Owner, Track, Source, Kind string }
	tracks := []liveTrack{{p.scope.TenantID, p.scope.EpisodeID, p.conn, micName, "microphone", "audio"}}
	for camera := range what.cameras {
		tracks = append(tracks, liveTrack{p.scope.TenantID, p.scope.EpisodeID, p.conn, cameraTrack(camera), "camera", "video"})
	}
	if what.screen {
		tracks = append(tracks, liveTrack{p.scope.TenantID, p.scope.EpisodeID, p.conn, screenName, "screen", "video"})
	}
	var lines []byte
	for _, track := range tracks {
		line, err := json.Marshal(track)
		if err != nil {
			t.Fatal(err)
		}
		lines = append(append(lines, line...), '\n')
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if _, err := file.Write(lines); err != nil {
		t.Fatal(err)
	}
}
