package recorderworker

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

// TestOpusTranscriptVerticalFixture is the Go half of the cross-language
// vertical proof. With CHALK_OPUS_VERTICAL_DIR set it stores and reloads a v3
// capture bundle, streams it into direct Ogg, and writes the exact bytes plus
// provider timestamps that the dispatcher test remaps through a mock MAI.
func TestOpusTranscriptVerticalFixture(t *testing.T) {
	directory := os.Getenv("CHALK_OPUS_VERTICAL_DIR")
	if directory == "" {
		t.Skip("set CHALK_OPUS_VERTICAL_DIR to write the vertical fixture")
	}
	input := opusTranscriptTestPackets(
		opusTranscriptSilenceSection(0, 500),
		opusTranscriptSpeechSection(500, 1_000),
		opusTranscriptSilenceSection(1_000, 2_500),
		opusTranscriptSpeechSection(2_500, 3_500),
		opusTranscriptSilenceSection(3_500, 4_000),
	)
	track := recordingbundle.TrackIdentity{TrackID: "microphone", Epoch: 1, MID: "0", Codec: "opus", Layer: "auto"}
	stored := storeOpusTranscriptTestBundle(t, input, track)
	var batches []OpusTranscriptBatch
	builder := NewOpusTranscriptBundleSourceBuilder(track, func(batch OpusTranscriptBatch) error {
		batches = append(batches, batch)
		return nil
	})
	if err := builder.AddBundle(stored); err != nil {
		t.Fatalf("consume stored bundle: %v", err)
	}
	if _, err := builder.Close(); err != nil {
		t.Fatalf("close bundle builder: %v", err)
	}
	if len(batches) != 1 {
		t.Fatalf("batches=%d, want 1", len(batches))
	}
	if err := os.MkdirAll(directory, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "batch-0.ogg"), batches[0].Audio, 0o644); err != nil {
		t.Fatal(err)
	}
	sourceStart, err := batches[0].SourceSeconds(0.5, OpusTranscriptEdgeStart)
	if err != nil {
		t.Fatal(err)
	}
	sourceEnd, err := batches[0].SourceSeconds(1.5, OpusTranscriptEdgeEnd)
	if err != nil {
		t.Fatal(err)
	}
	metadata := map[string]any{
		"batch_file":           "batch-0.ogg",
		"duration_ms":          2_140,
		"packed_start_seconds": 0.5,
		"packed_end_seconds":   1.5,
		"source_start_seconds": sourceStart,
		"source_end_seconds":   sourceEnd,
	}
	encoded, err := json.MarshalIndent(metadata, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "vertical.json"), append(encoded, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}
