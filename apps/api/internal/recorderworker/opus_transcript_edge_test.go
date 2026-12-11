package recorderworker

import (
	"bytes"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

func TestOpusTranscriptStoredBundleMatchesDirectChunking(t *testing.T) {
	input := opusTranscriptTestPackets(
		opusTranscriptSilenceSection(0, 500),
		opusTranscriptSpeechSection(500, 1_500),
		opusTranscriptSilenceSection(1_500, 2_000),
	)
	track := recordingbundle.TrackIdentity{TrackID: "microphone", Epoch: 1, MID: "0", Codec: "opus", Layer: "auto"}
	stored := storeOpusTranscriptTestBundle(t, input, track)
	want, err := chunkOpusTranscript(input)
	if err != nil || len(want) != 1 {
		t.Fatalf("direct batches=%d err=%v", len(want), err)
	}
	got, err := chunkStoredOpusTranscript(stored.Fragments, track.TrackID)
	if err != nil {
		t.Fatalf("chunk stored bundle: %v", err)
	}
	if len(got) != 1 || !bytes.Equal(got[0].Audio, want[0].Audio) || len(got[0].Spans) != len(want[0].Spans) || got[0].Spans[0] != want[0].Spans[0] {
		t.Fatalf("stored bundle output differs from direct chunking: batches=%d", len(got))
	}
	mapped, err := opusTranscriptSourceSeconds(got[0], 0.5, opusTranscriptEdgeStart)
	if err != nil || mapped < 0 {
		t.Fatalf("provider timestamp remap = %f, %v", mapped, err)
	}
}

// chunkStoredOpusTranscript streams one stored track with the timing
// transcriptionPreparation.admit uses: capture already normalized RTP time to
// the Recording clock, and a packet starts at that time floored to the
// millisecond.
func chunkStoredOpusTranscript(fragments []recordingbundle.RTPFragment, trackID string) ([]OpusTranscriptBatch, error) {
	var input []OpusTranscriptPacket
	for _, fragment := range fragments {
		if fragment.Track.TrackID != trackID {
			continue
		}
		for _, packet := range fragment.Packets {
			input = append(input, OpusTranscriptPacket{RTP: packet, AudioLevel: packet.AudioLevel, HasAudioLevel: packet.HasAudioLevel,
				RecordingRelativeMilliseconds: int64(packet.Timestamp) / opusTranscriptTicksPerMillisecond})
		}
	}
	return chunkOpusTranscript(input)
}

func storeOpusTranscriptTestBundle(t *testing.T, input []OpusTranscriptPacket, track recordingbundle.TrackIdentity) recordingbundle.Bundle {
	t.Helper()
	packets := make([]recordingbundle.RTPPacket, 0, len(input))
	var endMS int64
	for index, packet := range input {
		rtp := packet.RTP
		rtp.SequenceNumber = uint16(index + 1)
		rtp.ExtendedSequenceNumber = uint64(index + 1)
		rtp.Timestamp = uint32(packet.RecordingRelativeMilliseconds * 48)
		rtp.SSRC = 44
		rtp.PayloadType = 111
		rtp.AudioLevel = packet.AudioLevel
		rtp.HasAudioLevel = packet.HasAudioLevel
		packets = append(packets, rtp)
		endMS = packet.RecordingRelativeMilliseconds + 20
	}
	bundle := recordingbundle.Bundle{
		Version: recordingbundle.VersionV3,
		Manifest: recordingbundle.Manifest{
			Version: recordingbundle.VersionV3, RecordingID: "recording", CaptureEpoch: 1, Sequence: 1,
			RecorderEnvelopeDigest: "4242424242424242424242424242424242424242424242424242424242424242", AllocationVersion: 1,
			MonotonicRange: recordingbundle.TimeRange{StartMilliseconds: 0, EndMilliseconds: endMS},
			MediaRange:     recordingbundle.TimeRange{StartMilliseconds: 0, EndMilliseconds: endMS},
			CloseReason:    recordingbundle.CloseReasonFinalStop,
			Encryption: recordingbundle.EncryptionContext{
				Environment: "test", TenantID: "tenant", EpisodeID: "episode", RecordingID: "recording", JobID: "job", BundleSchema: recordingbundle.VersionV3,
			},
		},
		Fragments:      []recordingbundle.RTPFragment{{Track: track, Packets: packets}},
		TrackTimeline:  []recordingbundle.TrackTimelineEvent{},
		LayoutTimeline: []recordingbundle.LayoutTimelineEvent{},
		Gaps:           []recordingbundle.Gap{},
	}
	encoded, err := recordingbundle.Encode(bundle)
	if err != nil {
		t.Fatalf("encode bundle: %v", err)
	}
	stored, err := recordingbundle.Decode(encoded)
	if err != nil {
		t.Fatalf("decode bundle: %v", err)
	}
	return stored
}

func TestOpusTranscriptDTXGapUsesSpecValidPLC(t *testing.T) {
	sections := opusTranscriptTestPackets(
		opusTranscriptSilenceSection(0, 1_000),
		opusTranscriptSpeechSection(1_000, 2_000),
		opusTranscriptSpeechSection(2_500, 3_500),
		opusTranscriptSilenceSection(3_500, 4_500),
	)
	batches, err := chunkOpusTranscript(sections)
	if err != nil {
		t.Fatalf("chunk transcript with DTX gap: %v", err)
	}
	if len(batches) != 1 || len(batches[0].Spans) != 1 {
		t.Fatalf("batches/spans = %d/%d, want 1/1", len(batches), len(batches[0].Spans))
	}
	span := batches[0].Spans[0]
	spanDurationMS := (span.SourceEndOpusTicks - span.SourceStartOpusTicks) / 48
	if int64(batches[0].DurationSeconds*1_000+0.5) != spanDurationMS {
		t.Fatalf("packed duration %fs does not fill source span %dms", batches[0].DurationSeconds, spanDurationMS)
	}
	verifyOpusTranscriptOgg(t, batches[0], spanDurationMS)
}

func TestOpusTranscriptBatchCoversAtMostOneChunkOfRecordingTime(t *testing.T) {
	packets := opusTranscriptTestPackets(
		opusTranscriptSpeechSection(0, 2_000),
		opusTranscriptSilenceSection(2_000, 360_000),
		opusTranscriptSpeechSection(360_000, 362_000),
	)
	batches, err := chunkOpusTranscript(packets)
	if err != nil {
		t.Fatalf("chunk sparse speech: %v", err)
	}
	if len(batches) != 2 {
		t.Fatalf("batches = %d, want one per five-minute window", len(batches))
	}
	want := [][2]int64{{0, 2_160}, {359_840, 362_000}}
	for index, batch := range batches {
		if batch.SourceStartMillis != want[index][0] || batch.SourceEndMillis != want[index][1] || batch.SourceEndMillis-batch.SourceStartMillis > TranscriptionChunkMaximumMillis {
			t.Fatalf("batch %d source range = [%d,%d), want [%d,%d)", index, batch.SourceStartMillis, batch.SourceEndMillis, want[index][0], want[index][1])
		}
		if batch.Spans[0].SourceStartOpusTicks != 0 {
			t.Fatalf("batch %d first span starts at %d ticks, want 0", index, batch.Spans[0].SourceStartOpusTicks)
		}
		verifyOpusTranscriptOgg(t, batch, int64(batch.DurationSeconds*1_000+0.5))
	}
}
