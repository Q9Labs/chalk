package recorderworker

import (
	"errors"
	"fmt"
	"math"
	"sort"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

const (
	opusTranscriptClockRate           = 48_000
	opusTranscriptTicksPerMillisecond = opusTranscriptClockRate / 1_000
	opusTranscriptSpeechDBov          = 45
	opusTranscriptBridgeGapTicks      = opusTranscriptClockRate
	opusTranscriptPaddingTicks        = 7_200
	opusTranscriptMaximumBatchTicks   = 60 * opusTranscriptClockRate
	opusTranscriptMaximumSpanTag      = 60_000
)

var errInvalidOpusTranscript = errors.New("invalid Opus transcription input")

// OpusTranscriptPacket is one codec-native microphone RTP packet. AudioLevel
// is the raw RFC 6464 extension byte; its low seven bits are the level in
// -dBov. RecordingRelativeMilliseconds uses the Recording's authoritative
// recording_relative_ms timebase.
type OpusTranscriptPacket struct {
	RTP                           recordingbundle.RTPPacket
	AudioLevel                    uint8
	HasAudioLevel                 bool
	RecordingRelativeMilliseconds int64
}

// OpusTranscriptSpan maps one continuous interval of packed audio back to the
// Recording clock, relative to its batch's SourceStartMillis. Ticks are PCM
// samples at Opus's fixed 48 kHz output rate.
type OpusTranscriptSpan struct {
	SourceStartOpusTicks int64
	SourceEndOpusTicks   int64
	PackedStartOpusTicks int64
}

func (s OpusTranscriptSpan) packedEndOpusTicks() int64 {
	return s.PackedStartOpusTicks + s.SourceEndOpusTicks - s.SourceStartOpusTicks
}

type OpusTranscriptEdge string

const (
	OpusTranscriptEdgeStart OpusTranscriptEdge = "start"
	OpusTranscriptEdgeEnd   OpusTranscriptEdge = "end"
)

// OpusTranscriptBatch is one transcription chunk: at most 60 seconds of packed
// speech covering at most TranscriptionChunkMaximumMillis of the Recording
// clock, from SourceStartMillis up to SourceEndMillis.
type OpusTranscriptBatch struct {
	Audio             []byte
	DurationSeconds   float64
	SourceStartMillis int64
	SourceEndMillis   int64
	Spans             []OpusTranscriptSpan
	durationOpusTicks int64
}

// SourceSeconds maps a packed provider timestamp back to seconds after
// SourceStartMillis. The boundary rule matches the PCM prototype: an end
// timestamp on a span boundary belongs to the span that just ended.
func (b OpusTranscriptBatch) SourceSeconds(seconds float64, edge OpusTranscriptEdge) (float64, error) {
	if edge != OpusTranscriptEdgeStart && edge != OpusTranscriptEdgeEnd {
		return 0, fmt.Errorf("%w: timestamp edge", errInvalidOpusTranscript)
	}
	if math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 || seconds > b.DurationSeconds+0.05 {
		return 0, fmt.Errorf("%w: provider timestamp outside packed speech", errInvalidOpusTranscript)
	}
	packed := min(b.durationOpusTicks, int64(math.Round(seconds*opusTranscriptClockRate)))
	for index, span := range b.Spans {
		end := span.packedEndOpusTicks()
		if packed < end || (edge == OpusTranscriptEdgeEnd && packed == end) || index == len(b.Spans)-1 {
			return float64(span.SourceStartOpusTicks+packed-span.PackedStartOpusTicks) / opusTranscriptClockRate, nil
		}
	}
	return 0, fmt.Errorf("%w: provider timestamp has no source span", errInvalidOpusTranscript)
}

type opusTranscriptFrame struct {
	payload          []byte
	startOpusTicks   int64
	endOpusTicks     int64
	samples          uint64
	speech           bool
	explicitlySilent bool
}

type opusTranscriptRun struct {
	startOpusTicks int64
	endOpusTicks   int64
	firstFrame     int
	lastFrame      int
}

type opusTranscriptRange struct {
	firstFrame int
	endFrame   int
}

type opusTranscriptOutputPacket struct {
	payload        []byte
	startOpusTicks int64
	endOpusTicks   int64
	samples        uint64
}

// ChunkOpusTranscript converts one microphone's RTP stream into speech-packed
// Ogg/Opus batches without decoding or re-encoding audio. Silence trimming is
// quantized to compressed Opus packet boundaries; padding expands outward, so
// speech keeps at least the PCM pipeline's 150 ms of context.
func ChunkOpusTranscript(input []OpusTranscriptPacket) ([]OpusTranscriptBatch, error) {
	frames, err := opusTranscriptFrames(input)
	if err != nil || len(frames) == 0 {
		return nil, err
	}
	ranges := opusTranscriptSpeechRanges(frames)
	if len(ranges) == 0 {
		return nil, nil
	}
	return packOpusTranscriptRanges(frames, ranges)
}

func opusTranscriptFrames(input []OpusTranscriptPacket) ([]opusTranscriptFrame, error) {
	input = orderOpusTranscriptPackets(input)
	frames := make([]opusTranscriptFrame, 0, len(input))
	previousRecordingMS := int64(-1)
	previousEnd := int64(-1)
	for index, packet := range input {
		if packet.RecordingRelativeMilliseconds < 0 || packet.RecordingRelativeMilliseconds < previousRecordingMS {
			return nil, fmt.Errorf("%w: recording-relative packet order", errInvalidOpusTranscript)
		}
		previousRecordingMS = packet.RecordingRelativeMilliseconds
		payload := packet.RTP.Payload
		if len(payload) == 0 {
			// Empty RTP probes consume sequence numbers but no audio samples.
			continue
		}
		frame, err := opusTranscriptFrameFromPacket(packet)
		if err != nil {
			return nil, fmt.Errorf("%w: packet %d: %v", errInvalidOpusTranscript, index, err)
		}
		if frame.startOpusTicks < previousEnd {
			return nil, fmt.Errorf("%w: overlapping packet media time", errInvalidOpusTranscript)
		}
		previousEnd = frame.endOpusTicks
		frames = append(frames, frame)
	}
	return frames, nil
}

// orderOpusTranscriptPackets canonicalizes retransmitted and reordered RTP the
// same way a stored capture bundle does. Extended sequence numbers are already
// wrap-free; duplicate sequence positions are retransmissions and only their
// first copy carries media. Inputs that do not use extended sequence numbers at
// all (notably small hand-written tests) keep their caller-supplied order.
func orderOpusTranscriptPackets(input []OpusTranscriptPacket) []OpusTranscriptPacket {
	distinct := make(map[uint64]struct{}, len(input))
	for _, packet := range input {
		distinct[packet.RTP.ExtendedSequenceNumber] = struct{}{}
	}
	if len(distinct) <= 1 {
		return input
	}
	ordered := append([]OpusTranscriptPacket(nil), input...)
	sort.SliceStable(ordered, func(left, right int) bool {
		return ordered[left].RTP.ExtendedSequenceNumber < ordered[right].RTP.ExtendedSequenceNumber
	})
	seen := make(map[uint64]struct{}, len(ordered))
	result := ordered[:0]
	for _, packet := range ordered {
		key := packet.RTP.ExtendedSequenceNumber
		if _, duplicate := seen[key]; duplicate {
			continue
		}
		seen[key] = struct{}{}
		result = append(result, packet)
	}
	return result
}

func opusTranscriptFrameFromPacket(packet OpusTranscriptPacket) (opusTranscriptFrame, error) {
	payload := packet.RTP.Payload
	samples, err := recordingbundle.OpusPacketSamples(payload)
	if err != nil {
		return opusTranscriptFrame{}, err
	}
	start := packet.RecordingRelativeMilliseconds * opusTranscriptClockRate / 1_000
	speech := true
	if packet.HasAudioLevel {
		speech = packet.AudioLevel&0x7f <= opusTranscriptSpeechDBov
	}
	return opusTranscriptFrame{
		payload: payload, startOpusTicks: start, endOpusTicks: start + int64(samples), samples: samples,
		speech: speech, explicitlySilent: opusTranscriptExplicitSilence(payload),
	}, nil
}
