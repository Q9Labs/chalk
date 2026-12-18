package recorderworker

import (
	"context"
	"encoding/hex"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

// A real 20 ms mono Opus frame encoded by libopus from a 440 Hz tone. The
// frame is repeated only to make the test stream deterministic; ffmpeg still
// verifies that every packet is a valid Opus bitstream.
var opusTranscriptSpeechFrame = mustHex("789e1ea1e7fc954d4eaa18063ebf59e508c950ce163c5b006d0547d854536196d614a226773b5e7c893df9af1e6db63a70b60428378a519b4032a5f435bea10c199bfabbb6bd")
var opusTranscriptSilenceFrame = []byte{0xf8, 0xff, 0xfe}

func mustHex(value string) []byte {
	decoded, err := hex.DecodeString(value)
	if err != nil {
		panic(err)
	}
	return decoded
}

type opusTranscriptTestSection struct {
	startMS  int64
	endMS    int64
	payload  []byte
	level    uint8
	hasLevel bool
}

func opusTranscriptTestPackets(sections ...opusTranscriptTestSection) []OpusTranscriptPacket {
	var packets []OpusTranscriptPacket
	sequence := uint16(1)
	for _, section := range sections {
		for at := section.startMS; at < section.endMS; at += 20 {
			payload := append([]byte(nil), section.payload...)
			packets = append(packets, OpusTranscriptPacket{
				RTP:        recordingbundle.RTPPacket{SequenceNumber: sequence, ExtendedSequenceNumber: uint64(sequence), Timestamp: uint32(at * 48), SSRC: 42, PayloadType: 111, Payload: payload},
				AudioLevel: section.level, HasAudioLevel: section.hasLevel, RecordingRelativeMilliseconds: at,
			})
			sequence++
		}
	}
	return packets
}

func opusTranscriptSpeechSection(startMS, endMS int64) opusTranscriptTestSection {
	return opusTranscriptTestSection{startMS: startMS, endMS: endMS, payload: opusTranscriptSpeechFrame, level: 30, hasLevel: true}
}

func opusTranscriptSilenceSection(startMS, endMS int64) opusTranscriptTestSection {
	return opusTranscriptTestSection{startMS: startMS, endMS: endMS, payload: opusTranscriptSilenceFrame, level: 110, hasLevel: true}
}

func TestOpusTranscriptSpeechPackingSourceMapAndOggValidity(t *testing.T) {
	packets := opusTranscriptTestPackets(
		opusTranscriptSilenceSection(0, 1_000),
		opusTranscriptSpeechSection(1_000, 2_000),
		opusTranscriptSilenceSection(2_000, 4_500),
		opusTranscriptSpeechSection(4_500, 5_500),
		opusTranscriptSilenceSection(5_500, 6_500),
	)
	batches, err := chunkOpusTranscript(packets)
	if err != nil {
		t.Fatalf("chunk transcript: %v", err)
	}
	if len(batches) != 1 {
		t.Fatalf("batches = %d, want 1", len(batches))
	}
	batch := batches[0]
	if len(batch.Spans) != 2 {
		t.Fatalf("spans = %d, want 2", len(batch.Spans))
	}
	assertSpan := func(index int, sourceStartMS, sourceEndMS, packedStartMS int64) {
		t.Helper()
		span := batch.Spans[index]
		if span.SourceStartOpusTicks != sourceStartMS*48 || span.SourceEndOpusTicks != sourceEndMS*48 || span.PackedStartOpusTicks != packedStartMS*48 {
			t.Fatalf("span %d = {%d %d %d}, want {%d %d %d}", index, span.SourceStartOpusTicks, span.SourceEndOpusTicks, span.PackedStartOpusTicks, sourceStartMS*48, sourceEndMS*48, packedStartMS*48)
		}
	}
	// 150 ms of context expands outward to whole 20 ms packets: 160 ms here.
	// Spans count from the batch's source start, 840 ms into the Recording.
	if batch.SourceStartMillis != 840 || batch.SourceEndMillis != 5_660 {
		t.Fatalf("source range = [%d,%d), want [840,5660)", batch.SourceStartMillis, batch.SourceEndMillis)
	}
	assertSpan(0, 0, 1_320, 0)
	assertSpan(1, 3_500, 4_820, 1_320)
	if math.Abs(batch.DurationSeconds-2.64) > 0.000001 {
		t.Fatalf("duration = %fs, want 2.64s", batch.DurationSeconds)
	}
	assertSource := func(packed float64, edge opusTranscriptEdge, want float64) {
		t.Helper()
		got, err := opusTranscriptSourceSeconds(batch, packed, edge)
		if err != nil || math.Abs(got-want) > 0.000001 {
			t.Fatalf("sourceSeconds(%f,%s) = %f, %v; want %f", packed, edge, got, err, want)
		}
	}
	assertSource(0, opusTranscriptEdgeStart, 0)
	assertSource(0.5, opusTranscriptEdgeStart, 0.5)
	assertSource(1.32, opusTranscriptEdgeEnd, 1.32)
	assertSource(1.32, opusTranscriptEdgeStart, 3.5)
	assertSource(1.34, opusTranscriptEdgeStart, 3.52)
	assertSource(2.64, opusTranscriptEdgeEnd, 4.82)
	verifyOpusTranscriptOgg(t, batch, 2_640)
}

func TestOpusTranscriptSilenceQuietAndMissingAudioLevel(t *testing.T) {
	silent := opusTranscriptTestPackets(opusTranscriptTestSection{startMS: 0, endMS: 2_000, payload: opusTranscriptSilenceFrame, level: 127, hasLevel: true})
	batches, err := chunkOpusTranscript(silent)
	if err != nil || len(batches) != 0 {
		t.Fatalf("all-silent batches = %d, err=%v; want no batches", len(batches), err)
	}

	quiet := opusTranscriptTestPackets(opusTranscriptTestSection{startMS: 0, endMS: 2_000, payload: opusTranscriptSpeechFrame, level: 100, hasLevel: true})
	batches, err = chunkOpusTranscript(quiet)
	if err != nil || len(batches) != 1 {
		t.Fatalf("all-quiet batches = %d, err=%v; want one fallback batch", len(batches), err)
	}
	if math.Abs(batches[0].DurationSeconds-2) > 0.000001 {
		t.Fatalf("all-quiet duration = %fs, want 2s", batches[0].DurationSeconds)
	}

	thresholdSpeech := opusTranscriptTestPackets(opusTranscriptTestSection{startMS: 0, endMS: 200, payload: opusTranscriptSilenceFrame, level: 45, hasLevel: true})
	batches, err = chunkOpusTranscript(thresholdSpeech)
	if err != nil || len(batches) != 1 {
		t.Fatalf("-45 dBov boundary batches = %d, err=%v; want speech", len(batches), err)
	}
	thresholdSilence := opusTranscriptTestPackets(opusTranscriptTestSection{startMS: 0, endMS: 200, payload: opusTranscriptSilenceFrame, level: 46, hasLevel: true})
	batches, err = chunkOpusTranscript(thresholdSilence)
	if err != nil || len(batches) != 0 {
		t.Fatalf("one-step-below-threshold batches = %d, err=%v; want silence", len(batches), err)
	}

	missingLevelSilence := opusTranscriptTestPackets(opusTranscriptTestSection{startMS: 0, endMS: 1_000, payload: opusTranscriptSilenceFrame})
	batches, err = chunkOpusTranscript(missingLevelSilence)
	if err != nil || len(batches) != 0 {
		t.Fatalf("missing-audioLevel digital silence batches = %d, err=%v; want none", len(batches), err)
	}
	missingLevelVoice := opusTranscriptTestPackets(opusTranscriptTestSection{startMS: 0, endMS: 1_000, payload: opusTranscriptSpeechFrame})
	batches, err = chunkOpusTranscript(missingLevelVoice)
	if err != nil || len(batches) != 1 {
		t.Fatalf("missing-audioLevel voice batches = %d, err=%v; want one", len(batches), err)
	}
	if math.Abs(batches[0].DurationSeconds-1) > 0.000001 {
		t.Fatalf("missing-audioLevel voice duration = %fs, want 1s", batches[0].DurationSeconds)
	}
}

func TestOpusTranscriptSixtySecondBatching(t *testing.T) {
	batches, err := chunkOpusTranscript(opusTranscriptTestPackets(opusTranscriptSpeechSection(0, 130_000)))
	if err != nil {
		t.Fatalf("chunk long transcript: %v", err)
	}
	if len(batches) != 3 {
		t.Fatalf("batches = %d, want 3", len(batches))
	}
	for index, want := range []float64{60, 60, 10} {
		if math.Abs(batches[index].DurationSeconds-want) > 0.000001 {
			t.Fatalf("batch %d duration = %fs, want %fs", index, batches[index].DurationSeconds, want)
		}
		if batches[index].DurationSeconds > 60 {
			t.Fatalf("batch %d exceeds 60s", index)
		}
	}
	verifyOpusTranscriptOgg(t, batches[0], 60_000)
}

func TestOpusTranscriptRejectsInvalidInput(t *testing.T) {
	valid := opusTranscriptTestPackets(opusTranscriptSpeechSection(0, 40))
	invalid := append([]OpusTranscriptPacket(nil), valid...)
	invalid[1].RecordingRelativeMilliseconds = 0
	if _, err := chunkOpusTranscript(invalid); err == nil {
		t.Fatal("overlapping packet media time was accepted")
	}

	badFrameCount := []OpusTranscriptPacket{{RTP: recordingbundle.RTPPacket{Payload: []byte{0x03, 0x00}}, HasAudioLevel: true, AudioLevel: 30}}
	if _, err := chunkOpusTranscript(badFrameCount); err == nil {
		t.Fatal("zero-frame-count Opus packet was accepted")
	}
}

// chunkOpusTranscript drives the production streamer over one ordered
// microphone, with the passthrough replay transcriptionPreparation runs when a
// first pass saw only quiet (not explicitly silent) audio.
func chunkOpusTranscript(input []OpusTranscriptPacket) ([]OpusTranscriptBatch, error) {
	batches, result, err := streamOpusTranscript(input, false)
	if err != nil || result.SawSpeech || !result.SawQuiet {
		return batches, err
	}
	batches, _, err = streamOpusTranscript(input, true)
	return batches, err
}

func streamOpusTranscript(input []OpusTranscriptPacket, passthrough bool) ([]OpusTranscriptBatch, OpusTranscriptStreamResult, error) {
	var batches []OpusTranscriptBatch
	streamer := NewOpusTranscriptStreamer(func(batch OpusTranscriptBatch) error {
		batches = append(batches, batch)
		return nil
	}, passthrough)
	for _, packet := range input {
		if err := streamer.AddPacket(packet); err != nil {
			return nil, OpusTranscriptStreamResult{}, err
		}
	}
	result, err := streamer.Close()
	return batches, result, err
}

type opusTranscriptEdge string

const (
	opusTranscriptEdgeStart opusTranscriptEdge = "start"
	opusTranscriptEdgeEnd   opusTranscriptEdge = "end"
)

// opusTranscriptSourceSeconds is the Go oracle for the dispatcher's span
// mapping: it maps a packed provider timestamp back to seconds after the
// batch's SourceStartMillis. An end timestamp on a span boundary belongs to the
// span that just ended.
func opusTranscriptSourceSeconds(batch OpusTranscriptBatch, seconds float64, edge opusTranscriptEdge) (float64, error) {
	if len(batch.Spans) == 0 || math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 || seconds > batch.DurationSeconds+0.05 {
		return 0, fmt.Errorf("%w: provider timestamp outside packed speech", errInvalidOpusTranscript)
	}
	packedEnd := func(span OpusTranscriptSpan) int64 {
		return span.PackedStartOpusTicks + span.SourceEndOpusTicks - span.SourceStartOpusTicks
	}
	packed := min(packedEnd(batch.Spans[len(batch.Spans)-1]), int64(math.Round(seconds*opusTranscriptClockRate)))
	for index, span := range batch.Spans {
		end := packedEnd(span)
		if packed < end || (edge == opusTranscriptEdgeEnd && packed == end) || index == len(batch.Spans)-1 {
			return float64(span.SourceStartOpusTicks+packed-span.PackedStartOpusTicks) / opusTranscriptClockRate, nil
		}
	}
	return 0, fmt.Errorf("%w: provider timestamp has no source span", errInvalidOpusTranscript)
}

func verifyOpusTranscriptOgg(t *testing.T, batch OpusTranscriptBatch, expectedDurationMS int64) {
	t.Helper()
	if _, err := exec.LookPath("ffprobe"); err != nil {
		t.Skip("ffprobe is required to verify Ogg/Opus")
	}
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg is required to decode Ogg/Opus")
	}
	path := filepath.Join(t.TempDir(), "speech.ogg")
	if err := os.WriteFile(path, batch.Audio, 0o600); err != nil {
		t.Fatalf("write Ogg fixture: %v", err)
	}
	runner := ExecCommandRunner{}
	facts, err := probeMediaFacts(context.Background(), runner, path)
	if err != nil {
		t.Fatalf("ffprobe rejected Ogg: %v", err)
	}
	if len(facts.Streams) != 1 || facts.Streams[0].CodecType != "audio" || facts.Streams[0].CodecName != "opus" || facts.Streams[0].SampleRate != "48000" || facts.Streams[0].Channels != 1 {
		t.Fatalf("unexpected ffprobe streams: %+v", facts.Streams)
	}
	durationMS, err := ParseDurationMs(facts.Format.Duration)
	if err != nil || absoluteInt64(durationMS-expectedDurationMS) > 20 {
		t.Fatalf("Ogg duration %dms, err=%v; want %dms", durationMS, err, expectedDurationMS)
	}
	decodeOutput, err := runner.Run(context.Background(), "ffmpeg", "-v", "error", "-i", path, "-f", "null", "-")
	if err != nil {
		t.Fatalf("ffmpeg rejected Ogg: %v\n%s", err, decodeOutput)
	}
}
