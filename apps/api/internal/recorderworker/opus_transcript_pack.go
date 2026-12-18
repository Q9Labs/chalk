package recorderworker

import (
	"bytes"
	"fmt"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

func opusTranscriptExplicitSilence(payload []byte) bool {
	if len(payload) == 0 {
		return true
	}
	// A one-byte code-0 packet is a zero-length frame: Ogg Opus uses it as an
	// explicit PLC placeholder, never as meaningful speech energy.
	if len(payload) == 1 && payload[0]&0x03 == 0 {
		return true
	}
	// libopus emits this exact 20 ms packet for digital silence.
	return bytes.Equal(payload, []byte{0xf8, 0xff, 0xfe})
}

type opusTranscriptBatchBuilder struct {
	packets         []opusTranscriptOutputPacket
	spans           []OpusTranscriptSpan
	packedOpusTicks int64
	lastSourceEnd   int64
}

func opusTranscriptAddPacket(builder *opusTranscriptBatchBuilder, batches *[]OpusTranscriptBatch, packet opusTranscriptOutputPacket) error {
	full := builder.packedOpusTicks > 0 && builder.packedOpusTicks+int64(packet.samples) > opusTranscriptMaximumBatchTicks
	// A batch also covers at most one transcription chunk of the Recording clock,
	// however much silence the trimming removed between its spans.
	wide := len(builder.spans) > 0 && opusTranscriptCeilMillis(packet.endOpusTicks)-builder.spans[0].SourceStartOpusTicks/opusTranscriptTicksPerMillisecond > TranscriptionChunkMaximumMillis
	if full || wide {
		if err := opusTranscriptFlushBatch(builder, batches); err != nil {
			return err
		}
	}
	if int64(packet.samples) > opusTranscriptMaximumBatchTicks {
		return fmt.Errorf("%w: packet exceeds batch duration", errInvalidOpusTranscript)
	}
	if len(builder.packets) == 0 || packet.startOpusTicks != builder.lastSourceEnd {
		builder.spans = append(builder.spans, OpusTranscriptSpan{SourceStartOpusTicks: packet.startOpusTicks, SourceEndOpusTicks: packet.endOpusTicks, PackedStartOpusTicks: builder.packedOpusTicks})
	} else {
		builder.spans[len(builder.spans)-1].SourceEndOpusTicks = packet.endOpusTicks
	}
	builder.packets = append(builder.packets, packet)
	builder.packedOpusTicks += int64(packet.samples)
	builder.lastSourceEnd = packet.endOpusTicks
	return nil
}

func opusTranscriptFlushBatch(builder *opusTranscriptBatchBuilder, batches *[]OpusTranscriptBatch) error {
	if len(builder.packets) == 0 {
		return nil
	}
	// Spans are stored relative to the batch's first whole millisecond, which
	// is the start of the transcription chunk the batch becomes.
	sourceStartMillis := builder.spans[0].SourceStartOpusTicks / opusTranscriptTicksPerMillisecond
	spans := make([]OpusTranscriptSpan, len(builder.spans))
	for index, span := range builder.spans {
		base := sourceStartMillis * opusTranscriptTicksPerMillisecond
		spans[index] = OpusTranscriptSpan{SourceStartOpusTicks: span.SourceStartOpusTicks - base, SourceEndOpusTicks: span.SourceEndOpusTicks - base, PackedStartOpusTicks: span.PackedStartOpusTicks}
	}
	audio, err := muxOpusTranscriptOgg(builder.packets, spans)
	if err != nil {
		return err
	}
	durationTicks := builder.packedOpusTicks
	*batches = append(*batches, OpusTranscriptBatch{
		Audio: audio, DurationSeconds: float64(durationTicks) / opusTranscriptClockRate,
		SourceStartMillis: sourceStartMillis, SourceEndMillis: opusTranscriptCeilMillis(builder.lastSourceEnd),
		Spans: spans,
	})
	*builder = opusTranscriptBatchBuilder{packets: builder.packets[:0], spans: builder.spans[:0]}
	return nil
}

// opusTranscriptPLCPackets conceals the missing audio between two packets of
// one speech run. Concealment comes in whole 2.5 ms Opus frames, but packet
// starts are whole milliseconds on the Recording clock, so a gap after a
// capture clock correction can end 1 to 2 ms past the last frame that fits.
// Only the frames that fit are concealed. The rest, under 2.5 ms, is left out
// of the packed audio: the next packet then starts a new source span, and the
// span map keeps every later timestamp on Recording time. Failing here would
// fail the whole Recording's transcript on every attempt.
func opusTranscriptPLCPackets(startOpusTicks, endOpusTicks int64) ([]opusTranscriptOutputPacket, error) {
	concealed := (endOpusTicks - startOpusTicks) / opusTranscriptConcealmentTicks * opusTranscriptConcealmentTicks
	if concealed <= 0 {
		return nil, nil
	}
	frames, ok := recordingbundle.OpusConcealment(concealed)
	if !ok {
		return nil, fmt.Errorf("%w: interior audio gap is not representable in Opus frames", errInvalidOpusTranscript)
	}
	packets := make([]opusTranscriptOutputPacket, 0, len(frames))
	at := startOpusTicks
	for _, frame := range frames {
		packets = append(packets, opusTranscriptOutputPacket{payload: frame.Payload, startOpusTicks: at, endOpusTicks: at + frame.Samples, samples: uint64(frame.Samples)})
		at += frame.Samples
	}
	return packets, nil
}

func opusTranscriptCeilMillis(ticks int64) int64 {
	return (ticks + opusTranscriptTicksPerMillisecond - 1) / opusTranscriptTicksPerMillisecond
}
