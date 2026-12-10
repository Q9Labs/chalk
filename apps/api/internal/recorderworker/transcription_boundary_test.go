package recorderworker

import (
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingrender"
)

// Capture freezes a Recording's end on the wall clock, so it usually lands
// inside the final 20 ms Opus packet. These tests run the whole preparation and
// commit, which validates the manifest, at such ends.

func runBoundaryTranscription(t *testing.T, fixture *transcriptionAttemptFixture) *recordingrender.TranscriptionSource {
	t.Helper()
	factory, err := NewTranscriptionAttemptFactory(ProductionRenderAttemptConfig{Control: fixture.fake, WorkRoot: t.TempDir(), Environment: "test"})
	if err != nil {
		t.Fatal(err)
	}
	if err := fixture.run(t, factory); err != nil {
		t.Fatalf("run transcription attempt: %v", err)
	}
	if fixture.fake.commit == nil {
		t.Fatal("transcription preparation did not commit")
	}
	return fixture.fake.commit.TranscriptionSource
}

func assertSingleBoundaryChunk(t *testing.T, source *recordingrender.TranscriptionSource, startMS, endMS int64) recordingrender.TranscriptionChunk {
	t.Helper()
	if source == nil || len(source.Chunks) != 1 {
		t.Fatalf("source = %+v, want one chunk", source)
	}
	chunk := source.Chunks[0]
	duration := chunk.Object.DurationMillis
	if chunk.StartMillis != startMS || chunk.EndMillis != endMS || chunk.SourceEndMillis != endMS-startMS || duration == nil || *duration != endMS-startMS {
		t.Fatalf("chunk = %+v (object duration %v), want %d..%d", chunk, duration, startMS, endMS)
	}
	return chunk
}

// v3 with someone speaking at stop: the end falls 10 ms into a speech packet.
// That packet is dropped, so the chunk ends on the last whole packet and the
// earlier speech still maps back to its exact Recording time.
func TestTranscriptionEndsOnLastWholePacketWhenEndSplitsSpeech(t *testing.T) {
	const durationMS = 5_510
	fixture := newMicrophoneTranscriptionFixture(t, durationMS, recordingbundle.VersionV3, opusTranscriptTestPackets(
		opusTranscriptSilenceSection(0, 1_000),
		opusTranscriptSpeechSection(1_000, 2_000),
		opusTranscriptSilenceSection(2_000, 4_500),
		opusTranscriptSpeechSection(4_500, 5_520),
	))
	source := runBoundaryTranscription(t, fixture)
	chunk := assertSingleBoundaryChunk(t, source, 840, 5_500)
	audio := fixture.fake.objects[chunk.Object.Object.ObjectKey]
	for _, want := range []struct{ packedSeconds, recordingMS float64 }{{0.16, 1_000}, {1.32, 4_340}, {1.48, 4_500}} {
		seconds, err := opusTranscriptSpanSeconds(t, audio, want.packedSeconds)
		if err != nil {
			t.Fatal(err)
		}
		if got := float64(chunk.StartMillis) + seconds*1_000; got < want.recordingMS-0.5 || got > want.recordingMS+0.5 {
			t.Fatalf("packed %.2f s remapped to %.1f ms, want %.0f", want.packedSeconds, got, want.recordingMS)
		}
	}
}

// v2 carries no audio levels, so the whole stream is kept and its final packet
// always risks straddling the end.
func TestTranscriptionEndsOnLastWholePacketForContinuousV2Stream(t *testing.T) {
	const durationMS = 2_013
	fixture := newMicrophoneTranscriptionFixture(t, durationMS, recordingbundle.Version, opusTranscriptTestPackets(
		opusTranscriptSpeechSection(0, 2_020),
	))
	assertSingleBoundaryChunk(t, runBoundaryTranscription(t, fixture), 0, 2_000)
}

// An end exactly on a packet boundary keeps that final packet.
func TestTranscriptionKeepsFinalPacketEndingExactlyAtEnd(t *testing.T) {
	const durationMS = 5_520
	fixture := newMicrophoneTranscriptionFixture(t, durationMS, recordingbundle.VersionV3, opusTranscriptTestPackets(
		opusTranscriptSilenceSection(0, 4_500),
		opusTranscriptSpeechSection(4_500, durationMS),
	))
	assertSingleBoundaryChunk(t, runBoundaryTranscription(t, fixture), 4_340, durationMS)
}

// A Recording whose only packet straddles the end has no whole packet of
// speech, so it commits like a silent Recording: no transcription source.
func TestTranscriptionWithOnlyStraddlingPacketCommitsNoSource(t *testing.T) {
	const durationMS = 1_010
	fixture := newMicrophoneTranscriptionFixture(t, durationMS, recordingbundle.VersionV3, opusTranscriptTestPackets(
		opusTranscriptSpeechSection(1_000, 1_020),
	))
	if source := runBoundaryTranscription(t, fixture); source != nil {
		t.Fatalf("source = %+v, want none", source)
	}
}
