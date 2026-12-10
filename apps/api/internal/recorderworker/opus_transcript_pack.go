package recorderworker

import (
	"bytes"
	"fmt"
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

func opusTranscriptSpeechRanges(frames []opusTranscriptFrame) []opusTranscriptRange {
	var runs []opusTranscriptRun
	for index, frame := range frames {
		if !frame.speech {
			continue
		}
		last := len(runs) - 1
		if last < 0 || frame.startOpusTicks-runs[last].endOpusTicks >= opusTranscriptBridgeGapTicks {
			runs = append(runs, opusTranscriptRun{startOpusTicks: frame.startOpusTicks, endOpusTicks: frame.endOpusTicks, firstFrame: index, lastFrame: index})
			continue
		}
		runs[last].endOpusTicks = frame.endOpusTicks
		runs[last].lastFrame = index
	}
	if len(runs) == 0 {
		quiet := false
		for _, frame := range frames {
			if !frame.explicitlySilent {
				quiet = true
				break
			}
		}
		if !quiet {
			return nil
		}
		// Low level alone does not prove digital silence. Preserve the full
		// nonzero track, as the PCM pipeline does.
		return []opusTranscriptRange{{firstFrame: 0, endFrame: len(frames)}}
	}

	ranges := make([]opusTranscriptRange, 0, len(runs))
	for _, run := range runs {
		paddedStart := max(int64(0), run.startOpusTicks-opusTranscriptPaddingTicks)
		paddedEnd := run.endOpusTicks + opusTranscriptPaddingTicks
		first := run.firstFrame
		for first > 0 && frames[first-1].endOpusTicks > paddedStart {
			first--
		}
		end := run.lastFrame + 1
		for end < len(frames) && frames[end].startOpusTicks < paddedEnd {
			end++
		}
		ranges = append(ranges, opusTranscriptRange{firstFrame: first, endFrame: end})
	}
	return ranges
}

func packOpusTranscriptRanges(frames []opusTranscriptFrame, ranges []opusTranscriptRange) ([]OpusTranscriptBatch, error) {
	batches := make([]OpusTranscriptBatch, 0, 1)
	builder := opusTranscriptBatchBuilder{}
	for _, frameRange := range ranges {
		previousEnd := int64(-1)
		for index := frameRange.firstFrame; index < frameRange.endFrame; index++ {
			frame := frames[index]
			if previousEnd >= 0 && frame.startOpusTicks > previousEnd {
				fillers, err := opusTranscriptPLCPackets(previousEnd, frame.startOpusTicks)
				if err != nil {
					return nil, err
				}
				for _, filler := range fillers {
					if err := opusTranscriptAddPacket(&builder, &batches, filler); err != nil {
						return nil, err
					}
				}
			}
			if err := opusTranscriptAddPacket(&builder, &batches, opusTranscriptOutputPacket{payload: frame.payload, startOpusTicks: frame.startOpusTicks, endOpusTicks: frame.endOpusTicks, samples: frame.samples}); err != nil {
				return nil, err
			}
			previousEnd = frame.endOpusTicks
		}
	}
	if err := opusTranscriptFlushBatch(&builder, &batches); err != nil {
		return nil, err
	}
	return batches, nil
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
		Spans: spans, durationOpusTicks: durationTicks,
	})
	*builder = opusTranscriptBatchBuilder{packets: builder.packets[:0], spans: builder.spans[:0]}
	return nil
}

var opusTranscriptPLCConfigurations = []struct {
	samples int64
	toc     byte
}{
	{samples: 960, toc: 0xf8},
	{samples: 480, toc: 0xf0},
	{samples: 240, toc: 0xe8},
	{samples: 120, toc: 0xe0},
}

func opusTranscriptPLCPackets(startOpusTicks, endOpusTicks int64) ([]opusTranscriptOutputPacket, error) {
	remaining := endOpusTicks - startOpusTicks
	if remaining <= 0 || remaining%120 != 0 {
		return nil, fmt.Errorf("%w: interior audio gap is not representable in Opus frames", errInvalidOpusTranscript)
	}
	count := remaining / 120
	packets := make([]opusTranscriptOutputPacket, 0, count/8+1)
	at := startOpusTicks
	for remaining > 0 {
		configuration := opusTranscriptPLCConfigurations[len(opusTranscriptPLCConfigurations)-1]
		for _, candidate := range opusTranscriptPLCConfigurations {
			if candidate.samples <= remaining {
				configuration = candidate
				break
			}
		}
		packets = append(packets, opusTranscriptOutputPacket{payload: []byte{configuration.toc}, startOpusTicks: at, endOpusTicks: at + configuration.samples, samples: uint64(configuration.samples)})
		at += configuration.samples
		remaining -= configuration.samples
	}
	return packets, nil
}

func opusTranscriptCeilMillis(ticks int64) int64 {
	return (ticks + opusTranscriptTicksPerMillisecond - 1) / opusTranscriptTicksPerMillisecond
}
