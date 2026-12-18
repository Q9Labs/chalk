package recorderworker

import (
	"math"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

// FuzzOpusTranscriptChunker feeds attacker-controlled packet sizes, levels,
// timing holes, and Opus bytes through the pure-Go packer. Valid results must
// remain inside the provider's hard 60-second batch bound and monotonic span
// invariants; malformed Opus may be rejected but must never panic or produce
// impossible output.
func FuzzOpusTranscriptChunker(f *testing.F) {
	seed := []byte{1, 30, 0, 72}
	seed = append(seed, opusTranscriptSpeechFrame...)
	f.Add(seed)
	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) > 4096 {
			return
		}
		packets := make([]OpusTranscriptPacket, 0, 16)
		position := 0
		var at int64
		for index := 0; position+4 <= len(data) && index < 16; index++ {
			// Whole-millisecond gaps, as the Recording clock places packets: most are
			// not whole 2.5 ms Opus frames.
			gap := int64(data[position]) * 23
			level := data[position+1]
			payloadLength := int(data[position+2])<<8 | int(data[position+3])
			position += 4
			if payloadLength > len(data)-position {
				payloadLength = len(data) - position
			}
			payload := append([]byte(nil), data[position:position+payloadLength]...)
			position += payloadLength
			at += gap
			packets = append(packets, OpusTranscriptPacket{
				RTP:        recordingbundle.RTPPacket{SequenceNumber: uint16(index + 1), ExtendedSequenceNumber: uint64(index + 1), Timestamp: uint32(at * 48), SSRC: 7, PayloadType: 111, Payload: payload},
				AudioLevel: level, HasAudioLevel: true, RecordingRelativeMilliseconds: at,
			})
			at += 20
		}
		batches, err := chunkOpusTranscript(packets)
		if err != nil {
			return
		}
		for _, batch := range batches {
			if len(batch.Audio) == 0 || batch.DurationSeconds <= 0 || batch.DurationSeconds > 60+0.000001 || math.IsNaN(batch.DurationSeconds) {
				t.Fatalf("invalid batch duration/bytes: bytes=%d duration=%f", len(batch.Audio), batch.DurationSeconds)
			}
			// The dispatcher's span tag rules: packed audio is contiguous and source
			// spans never overlap.
			previousPacked, previousSourceEnd := int64(0), int64(0)
			for _, span := range batch.Spans {
				if span.SourceStartOpusTicks < previousSourceEnd || span.SourceEndOpusTicks <= span.SourceStartOpusTicks || span.PackedStartOpusTicks != previousPacked {
					t.Fatalf("invalid span %+v", span)
				}
				previousPacked = span.PackedStartOpusTicks + span.SourceEndOpusTicks - span.SourceStartOpusTicks
				previousSourceEnd = span.SourceEndOpusTicks
			}
			if math.Abs(batch.DurationSeconds-float64(previousPacked)/opusTranscriptClockRate) > 0.000001 {
				t.Fatalf("duration %fs does not match %d packed ticks", batch.DurationSeconds, previousPacked)
			}
			if _, err := opusTranscriptSourceSeconds(batch, 0, opusTranscriptEdgeStart); err != nil {
				t.Fatalf("zero timestamp does not map: %v", err)
			}
		}
	})
}
