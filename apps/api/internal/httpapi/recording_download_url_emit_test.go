package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/obs"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type playbackMintRecordingService struct {
	recording recordings.Recording
}

func (s playbackMintRecordingService) Get(context.Context, utilities.ID, utilities.ID) (recordings.Recording, error) {
	return s.recording, nil
}

func (playbackMintRecordingService) List(context.Context, utilities.ID, utilities.ID, utilities.ID, pagination.PageRequest) (recordings.RecordingList, error) {
	return recordings.RecordingList{}, nil
}

type playbackMintExportService struct {
	state recordingpipeline.ArtifactState
}

func (playbackMintExportService) RequestExport(context.Context, recordingpipeline.ExportInput) (recordingpipeline.Job, error) {
	return recordingpipeline.Job{}, nil
}

func (s playbackMintExportService) GetArtifactState(context.Context, utilities.ID, utilities.ID) (recordingpipeline.ArtifactState, error) {
	return s.state, nil
}

type playbackMintDownloadService struct {
	signed objectstorage.SignedURL
}

func (s playbackMintDownloadService) CreateDownloadURL(context.Context, objectstorage.CreateDownloadURLInput) (objectstorage.SignedURL, error) {
	return s.signed, nil
}

func playbackMintTestID(t *testing.T, value string) utilities.ID {
	t.Helper()
	id, err := utilities.ParseID(value)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// TestPlaybackURLMintedEmitter drives the production download-url endpoint and captures the
// production playback.url_minted row. CHALK_PLAYBACK_MINT_OUT lets the fault harness hand the row
// to its local evidence log; the test itself proves the endpoint emitted it.
func TestPlaybackURLMintedEmitter(t *testing.T) {
	var output bytes.Buffer
	obs.Configure(obs.Config{Logger: slog.New(slog.NewJSONHandler(&output, nil)), Module: "api", Env: "test", SourceID: "src-test"})
	t.Cleanup(func() { obs.Configure(obs.Config{Module: "api", Env: "test", SourceID: "src-test"}) })

	tenant := playbackMintTestID(t, "11111111-1111-4111-8111-111111111111")
	space := playbackMintTestID(t, "22222222-2222-4222-8222-222222222222")
	episode := playbackMintTestID(t, "33333333-3333-4333-8333-333333333333")
	recordingID := playbackMintTestID(t, "44444444-4444-4444-8444-444444444444")
	jobID := playbackMintTestID(t, "77777777-7777-4777-8777-777777777777")
	key := "tenants/11111111-1111-4111-8111-111111111111/recordings/44444444-4444-4444-8444-444444444444.mp4"
	signedAt := time.Date(2026, 3, 1, 12, 2, 0, 0, time.UTC)
	signed := objectstorage.SignedURL{Method: "GET", URL: "https://objects.example/video.mp4", SignedAt: signedAt, ExpiresAt: signedAt.Add(5 * time.Minute), SignedHeader: map[string][]string{}}
	endpoint := createRecordingDownloadURLEndpoint(
		playbackMintRecordingService{recording: recordings.Recording{ID: recordingID, TenantID: tenant, SpaceID: space, EpisodeID: episode, Status: recordings.StatusCompleted, StorageProvider: recordings.StorageProviderR2, StorageKey: &key}},
		playbackMintExportService{state: recordingpipeline.ArtifactState{ExportStatus: recordingpipeline.ExportStatusReady, ExportJobID: &jobID}},
		playbackMintDownloadService{signed: signed},
		nil,
	)
	_, err := endpoint.handle(context.Background(), createRecordingDownloadURLEndpointRequest{TenantID: tenant, RecordingID: recordingID, Body: createRecordingDownloadURLRequest{ExpiresInSeconds: 300, Download: true}})
	if err != nil {
		t.Fatalf("create download url: %v", err)
	}

	var row map[string]any
	for _, line := range bytes.Split(bytes.TrimSpace(output.Bytes()), []byte("\n")) {
		if len(line) == 0 {
			continue
		}
		var candidate map[string]any
		if err := json.Unmarshal(line, &candidate); err != nil {
			t.Fatalf("obs row is not json: %v", err)
		}
		if candidate["name"] == obs.EventPlaybackURLMinted {
			row = candidate
		}
	}
	if row == nil {
		t.Fatal("download-url endpoint emitted no playback.url_minted row")
	}
	if row["job_id"] != jobID.String() || row["tenant_id"] != tenant.String() || row["episode_id"] != episode.String() || row["playback_signed_ms"] != float64(signedAt.UnixMilli()) {
		t.Fatalf("mint row identity or times are wrong: %#v", row)
	}
	if path := os.Getenv("CHALK_PLAYBACK_MINT_OUT"); path != "" {
		encoded, err := json.Marshal(row)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, append(encoded, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}
