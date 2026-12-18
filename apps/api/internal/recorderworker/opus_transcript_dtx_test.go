package recorderworker

import (
	"encoding/hex"
	"math"
	"os"
	"strconv"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

// opusTranscriptWebRTCFixture loads libopus packets encoded the way a browser
// sends a microphone to the SFU (VOIP, 28 kbps, in-band FEC, DTX, and WebRTC's
// suppression of all but the first one-byte DTX packet). The source is 7 s of a
// -70 dBFS room with a synthetic "yes" at 1.00-1.38 s and "okay" at 5.00-5.44 s,
// both peaking at -40 dBFS. Like every capture written as recording_bundle.v1
// or v2, the packets carry no RFC 6464 audio level.
func opusTranscriptWebRTCFixture(t *testing.T) []OpusTranscriptPacket {
	t.Helper()
	encoded, err := os.ReadFile("testdata/opus-webrtc-dtx-quiet-words.txt")
	if err != nil {
		t.Fatal(err)
	}
	var packets []OpusTranscriptPacket
	for index, line := range strings.Split(strings.TrimSpace(string(encoded)), "\n") {
		fields := strings.Fields(line)
		startMS, err := strconv.ParseInt(fields[0], 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		payload, err := hex.DecodeString(fields[1])
		if err != nil {
			t.Fatal(err)
		}
		sequence := uint16(index + 1)
		packets = append(packets, OpusTranscriptPacket{
			RTP:                           recordingbundle.RTPPacket{SequenceNumber: sequence, ExtendedSequenceNumber: uint64(sequence), Timestamp: uint32(startMS * 48), SSRC: 9, PayloadType: 111, Payload: payload},
			RecordingRelativeMilliseconds: startMS,
		})
	}
	return packets
}

// Without levels, every DTX refresh frame used to count as speech. They arrive
// every 420 ms, inside the one-second bridge, so the whole 7 s went to the
// provider as one run. Only audio the browser kept sending is speech now.
func TestOpusTranscriptWithoutAudioLevelsDropsDTXSilence(t *testing.T) {
	batches, err := chunkOpusTranscript(opusTranscriptWebRTCFixture(t))
	if err != nil {
		t.Fatalf("chunk transcript: %v", err)
	}
	if len(batches) != 1 {
		t.Fatalf("batches = %d, want 1", len(batches))
	}
	batch := batches[0]
	if len(batch.Spans) != 2 {
		t.Fatalf("spans = %d, want one per word", len(batch.Spans))
	}
	base := batch.SourceStartMillis * opusTranscriptTicksPerMillisecond
	for index, word := range []struct{ startMS, endMS int64 }{{1_000, 1_380}, {5_000, 5_440}} {
		span := batch.Spans[index]
		startMS, endMS := (base+span.SourceStartOpusTicks)/opusTranscriptTicksPerMillisecond, (base+span.SourceEndOpusTicks)/opusTranscriptTicksPerMillisecond
		// DTX sends nothing before a word resumes it, so only trailing context
		// is guaranteed.
		if startMS > word.startMS || endMS < word.endMS+140 {
			t.Fatalf("span %d = [%d,%d) ms, want word [%d,%d) and 150 ms after it", index, startMS, endMS, word.startMS, word.endMS)
		}
	}
	// The browser sends continuously until DTX first engages, then only for
	// each word and its 200 ms hangover: 1.70 s and 0.82 s here.
	if math.Abs(batch.DurationSeconds-2.52) > 0.000001 {
		t.Fatalf("packed %.2fs of a 7s microphone, want 2.52s of continuously sent audio", batch.DurationSeconds)
	}
	verifyOpusTranscriptOgg(t, batch, int64(batch.DurationSeconds*1_000+0.5))
}

// A packet lost inside speech makes the next one start after a gap, which
// alone is not the end of speech: the run bridges the gap with concealment.
func TestOpusTranscriptWithoutAudioLevelsBridgesLostPackets(t *testing.T) {
	voice := func(startMS, endMS int64) opusTranscriptTestSection {
		return opusTranscriptTestSection{startMS: startMS, endMS: endMS, payload: opusTranscriptSpeechFrame}
	}
	batches, err := chunkOpusTranscript(opusTranscriptTestPackets(voice(0, 1_000), voice(1_020, 1_500), voice(1_540, 2_000)))
	if err != nil {
		t.Fatalf("chunk transcript: %v", err)
	}
	if len(batches) != 1 || len(batches[0].Spans) != 1 {
		t.Fatalf("batches = %d, want one batch with one span", len(batches))
	}
	if span := batches[0].Spans[0]; batches[0].SourceStartMillis != 0 || span.SourceEndOpusTicks != 2_000*opusTranscriptTicksPerMillisecond {
		t.Fatalf("span = %+v from %d ms, want [0,2000) ms", span, batches[0].SourceStartMillis)
	}
	verifyOpusTranscriptOgg(t, batches[0], 2_000)
}

// Loss, unlike DTX, skips RTP sequence numbers. Losing every other packet of
// the second word leaves no two survivors adjacent in time, but each one
// follows a sequence gap, so the word is still sent.
func TestOpusTranscriptWithoutAudioLevelsKeepsSpeechThroughHeavyLoss(t *testing.T) {
	var packets []OpusTranscriptPacket
	for index, packet := range opusTranscriptWebRTCFixture(t) {
		if packet.RecordingRelativeMilliseconds >= 5_000 && packet.RecordingRelativeMilliseconds < 5_820 && index%2 == 1 {
			continue
		}
		packets = append(packets, packet)
	}
	batches, err := chunkOpusTranscript(packets)
	if err != nil {
		t.Fatalf("chunk transcript: %v", err)
	}
	if len(batches) != 1 || len(batches[0].Spans) != 2 {
		t.Fatalf("batches = %d, want one batch with a span per word", len(batches))
	}
	batch := batches[0]
	base := batch.SourceStartMillis * opusTranscriptTicksPerMillisecond
	span := batch.Spans[1]
	startMS, endMS := (base+span.SourceStartOpusTicks)/opusTranscriptTicksPerMillisecond, (base+span.SourceEndOpusTicks)/opusTranscriptTicksPerMillisecond
	if startMS > 5_020 || endMS < 5_440 {
		t.Fatalf("second word span = [%d,%d) ms, want it to cover [5020,5440)", startMS, endMS)
	}
	verifyOpusTranscriptOgg(t, batch, int64(batch.DurationSeconds*1_000+0.5))
}
