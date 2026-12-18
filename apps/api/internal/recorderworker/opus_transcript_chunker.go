package recorderworker

import (
	"errors"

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
	// opusTranscriptConcealmentTicks is the shortest Opus frame, 2.5 ms: the
	// unit recordingbundle.OpusConcealment covers missing audio in.
	opusTranscriptConcealmentTicks = 120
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

// OpusTranscriptBatch is one transcription chunk: at most 60 seconds of packed
// speech covering at most TranscriptionChunkMaximumMillis of the Recording
// clock, from SourceStartMillis up to SourceEndMillis.
type OpusTranscriptBatch struct {
	Audio             []byte
	DurationSeconds   float64
	SourceStartMillis int64
	SourceEndMillis   int64
	Spans             []OpusTranscriptSpan
}

type opusTranscriptFrame struct {
	payload        []byte
	startOpusTicks int64
	endOpusTicks   int64
	samples        uint64
	speech         bool
	// quiet marks a frame below the speech level that is not provably silent.
	// A microphone of only quiet frames is transcribed whole.
	quiet   bool
	leveled bool
}

type opusTranscriptOutputPacket struct {
	payload        []byte
	startOpusTicks int64
	endOpusTicks   int64
	samples        uint64
}

func opusTranscriptFrameFromPacket(packet OpusTranscriptPacket) (opusTranscriptFrame, error) {
	payload := packet.RTP.Payload
	samples, err := recordingbundle.OpusPacketSamples(payload)
	if err != nil {
		return opusTranscriptFrame{}, err
	}
	start := packet.RecordingRelativeMilliseconds * opusTranscriptClockRate / 1_000
	silent := opusTranscriptExplicitSilence(payload)
	speech, quiet := !silent, false
	if packet.HasAudioLevel {
		speech = packet.AudioLevel&0x7f <= opusTranscriptSpeechDBov
		quiet = !speech && !silent
	}
	return opusTranscriptFrame{
		payload: payload, startOpusTicks: start, endOpusTicks: start + int64(samples), samples: samples,
		speech: speech, quiet: quiet, leveled: packet.HasAudioLevel,
	}, nil
}
