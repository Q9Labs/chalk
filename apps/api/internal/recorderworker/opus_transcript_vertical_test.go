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
	batches, err := chunkStoredOpusTranscript(stored.Fragments, track.TrackID)
	if err != nil {
		t.Fatalf("chunk stored bundle: %v", err)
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
	sourceStart, err := opusTranscriptSourceSeconds(batches[0], 0.5, opusTranscriptEdgeStart)
	if err != nil {
		t.Fatal(err)
	}
	sourceEnd, err := opusTranscriptSourceSeconds(batches[0], 1.5, opusTranscriptEdgeEnd)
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

// TestOpusTranscriptVerticalFixtureUnevenGap writes the Go half of the uneven
// gap proof: a stored v3 bundle whose second talk spurt resumes 7 ms after the
// first, which is not a whole 2.5 ms Opus frame. The dispatcher test checks
// that its own Ogg and span validation accept the batch and that a word at the
// resumed packet maps back to that packet's Recording time.
func TestOpusTranscriptVerticalFixtureUnevenGap(t *testing.T) {
	directory := os.Getenv("CHALK_OPUS_VERTICAL_DIR")
	if directory == "" {
		t.Skip("set CHALK_OPUS_VERTICAL_DIR to write the vertical fixture")
	}
	const resumeMS = 1_507
	input := opusTranscriptTestPackets(
		opusTranscriptSilenceSection(0, 500),
		opusTranscriptSpeechSection(500, 1_500),
		opusTranscriptSpeechSection(resumeMS, resumeMS+1_000),
		opusTranscriptSilenceSection(resumeMS+1_000, 3_000),
	)
	track := recordingbundle.TrackIdentity{TrackID: "microphone", Epoch: 1, MID: "0", Codec: "opus", Layer: "auto"}
	stored := storeOpusTranscriptTestBundle(t, input, track)
	batches, err := chunkStoredOpusTranscript(stored.Fragments, track.TrackID)
	if err != nil {
		t.Fatalf("chunk stored bundle: %v", err)
	}
	if len(batches) != 1 || len(batches[0].Spans) != 2 {
		t.Fatalf("batches=%d, want 1 with 2 spans", len(batches))
	}
	batch := batches[0]
	resumed := batch.Spans[1]
	if err := os.MkdirAll(directory, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "uneven-gap.ogg"), batch.Audio, 0o644); err != nil {
		t.Fatal(err)
	}
	metadata := map[string]any{
		"batch_file":           "uneven-gap.ogg",
		"duration_ms":          int64(batch.DurationSeconds*1_000 + 0.5),
		"packed_start_seconds": float64(resumed.PackedStartOpusTicks) / opusTranscriptClockRate,
		"packed_end_seconds":   batch.DurationSeconds,
		"source_start_seconds": float64(resumeMS-batch.SourceStartMillis) / 1_000,
		"source_end_seconds":   float64(batch.SourceEndMillis-batch.SourceStartMillis) / 1_000,
	}
	encoded, err := json.MarshalIndent(metadata, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "uneven-gap.json"), append(encoded, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}
