package recorderworker

import (
	"bytes"
	"encoding/hex"
	"os"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

func TestOpusTranscriptPreservesCompressedFrameSequenceAcrossBatchBoundary(t *testing.T) {
	input := opusTranscriptTestPackets(opusTranscriptSpeechSection(0, 130_000))
	batches, err := ChunkOpusTranscript(input)
	if err != nil {
		t.Fatalf("chunk continuous speech: %v", err)
	}
	if len(batches) != 3 {
		t.Fatalf("batches=%d, want 3", len(batches))
	}
	wantDurations := []float64{60, 60, 10}
	for index, want := range wantDurations {
		if batches[index].DurationSeconds != want {
			t.Fatalf("batch %d duration=%f, want %f", index, batches[index].DurationSeconds, want)
		}
	}
	got := make([][]byte, 0, len(input))
	for index := range batches {
		packets := opusTranscriptTestOggAudioPackets(t, batches[index].Audio)
		got = append(got, packets...)
	}
	if len(got) != len(input) {
		t.Fatalf("decoded packet count=%d, want exactly %d input speech packets", len(got), len(input))
	}
	for index := range input {
		if !bytes.Equal(got[index], input[index].RTP.Payload) {
			t.Fatalf("compressed speech packet %d changed, was dropped, or was duplicated", index)
		}
	}
}

// opusTranscriptTestOggAudioPackets extracts complete Ogg packets for the
// small Opus frames generated in these tests. Because every test frame is at
// most 255 bytes, no packet spans a page boundary; production muxing is still
// validated independently by ffmpeg/ffprobe in verifyOpusTranscriptOgg.
func opusTranscriptTestOggAudioPackets(t *testing.T, data []byte) [][]byte {
	t.Helper()
	packets := make([][]byte, 0)
	position := 0
	var continued []byte
	for position < len(data) {
		if len(data)-position < 27 || string(data[position:position+4]) != "OggS" {
			t.Fatalf("invalid Ogg page header at byte %d", position)
		}
		segmentCount := int(data[position+26])
		tableStart := position + 27
		payloadStart := tableStart + segmentCount
		if len(data) < payloadStart {
			t.Fatal("truncated Ogg segment table")
		}
		segments := data[tableStart:payloadStart]
		payloadSize := 0
		for _, size := range segments {
			payloadSize += int(size)
		}
		if len(data) < payloadStart+payloadSize {
			t.Fatal("truncated Ogg page payload")
		}
		cursor := payloadStart
		for _, size := range segments {
			length := int(size)
			continued = append(continued, data[cursor:cursor+length]...)
			cursor += length
			if length != 255 {
				packets = append(packets, append([]byte(nil), continued...))
				continued = nil
			}
		}
		position = payloadStart + payloadSize
	}
	if len(continued) != 0 {
		t.Fatal("unterminated continued Ogg packet")
	}
	if len(packets) < 2 || !bytes.HasPrefix(packets[0], []byte("OpusHead")) || !bytes.HasPrefix(packets[1], []byte("OpusTags")) {
		t.Fatalf("unexpected Ogg packet prefix count=%d", len(packets))
	}
	return packets[2:]
}

func TestOpusTranscriptValidFrameSizes(t *testing.T) {
	for _, test := range []struct {
		name         string
		frameSamples int64
	}{
		{name: "20", frameSamples: 960},
		{name: "40", frameSamples: 1_920},
		{name: "60", frameSamples: 2_880},
	} {
		t.Run(test.name+"ms", func(t *testing.T) {
			input := opusTranscriptValidFrameInput(t, test.name, test.frameSamples, 1_200)
			batches, err := ChunkOpusTranscript(input)
			if err != nil || len(batches) != 1 {
				t.Fatalf("batches=%d err=%v", len(batches), err)
			}
			if batches[0].DurationSeconds != 1.2 {
				t.Fatalf("duration=%f, want 1.2", batches[0].DurationSeconds)
			}
			verifyOpusTranscriptOgg(t, batches[0], 1_200)
			packets := opusTranscriptTestOggAudioPackets(t, batches[0].Audio)
			if len(packets) != len(input) {
				t.Fatalf("output packets=%d, want %d", len(packets), len(input))
			}
			for index := range input {
				if !bytes.Equal(packets[index], input[index].RTP.Payload) {
					t.Fatalf("frame %d changed", index)
				}
			}
		})
	}
}

func opusTranscriptValidFrameInput(t *testing.T, name string, frameSamples, durationMS int64) []OpusTranscriptPacket {
	t.Helper()
	encoded, err := os.ReadFile("testdata/opus-frame-" + name + ".hex")
	if err != nil {
		t.Fatal(err)
	}
	payload, err := hex.DecodeString(strings.TrimSpace(string(encoded)))
	if err != nil {
		t.Fatal(err)
	}
	frameMS := frameSamples / 48
	count := durationMS / frameMS
	packets := make([]OpusTranscriptPacket, 0, count)
	for index := int64(0); index < count; index++ {
		packets = append(packets, OpusTranscriptPacket{
			RTP:                           recordingbundle.RTPPacket{Payload: append([]byte(nil), payload...)},
			AudioLevel:                    20,
			HasAudioLevel:                 true,
			RecordingRelativeMilliseconds: index * frameMS,
		})
	}
	return packets
}
