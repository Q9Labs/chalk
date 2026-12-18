package recorderworker

import (
	"fmt"
	"math"
)

// OpusTranscriptBatchHandler receives each completed batch exactly once. The
// batch is independent of the streamer and may be retained by the caller.
type OpusTranscriptBatchHandler func(OpusTranscriptBatch) error

// OpusTranscriptStreamResult reports whether a first pass found speech. When
// it did not but SawQuiet is true, callers with a replayable source can run a
// second pass in passthrough mode to implement the all-quiet fallback without
// retaining the whole recording in memory.
type OpusTranscriptStreamResult struct {
	SawSpeech bool
	SawQuiet  bool
}

// OpusTranscriptStreamer chunks an ordered microphone stream with memory
// bounded by one 60-second batch plus the one-second speech-bridge lookahead.
// Input must already be deduplicated and ordered by the recording clock; bundle
// fragments are canonically ordered by extended RTP sequence before they reach
// this layer.
type OpusTranscriptStreamer struct {
	handler     OpusTranscriptBatchHandler
	passthrough bool

	builder opusTranscriptBatchBuilder

	previousRecordingMS int64
	previousSequence    uint64
	haveSequence        bool
	previousEnd         int64
	lastSpeechEnd       int64
	haveSpeech          bool
	active              bool
	emitting            bool
	emitEnd             int64
	silence             []opusTranscriptFrame
	sawSpeech           bool
	sawQuiet            bool
}

// NewOpusTranscriptStreamer returns a streamer that keeps speech with its
// context. A passthrough streamer keeps every packet, for the all-quiet
// replay.
func NewOpusTranscriptStreamer(handler OpusTranscriptBatchHandler, passthrough bool) *OpusTranscriptStreamer {
	return &OpusTranscriptStreamer{handler: handler, passthrough: passthrough, previousRecordingMS: -1, previousEnd: -1, emitEnd: -1}
}

func (s *OpusTranscriptStreamer) AddPacket(packet OpusTranscriptPacket) error {
	if packet.RecordingRelativeMilliseconds < 0 || packet.RecordingRelativeMilliseconds < s.previousRecordingMS {
		return fmt.Errorf("%w: recording-relative packet order", errInvalidOpusTranscript)
	}
	s.previousRecordingMS = packet.RecordingRelativeMilliseconds
	sequence := packet.RTP.ExtendedSequenceNumber
	lost := s.haveSequence && sequence > s.previousSequence+1
	s.previousSequence, s.haveSequence = sequence, true
	if len(packet.RTP.Payload) == 0 {
		return nil
	}
	frame, err := opusTranscriptFrameFromPacket(packet)
	if err != nil {
		return err
	}
	if frame.startOpusTicks < s.previousEnd {
		return fmt.Errorf("%w: overlapping packet media time", errInvalidOpusTranscript)
	}
	// Without a level, the sender's DTX is the speech decision. A browser stops
	// sending a silent microphone, keeping only a comfort-noise refresh every
	// 420 ms, so audio counts as speech only when it continues the packet
	// before it. A refresh would otherwise bridge the whole silence into one
	// run. Padding still restores the first packet of each talk spurt. DTX
	// sends no packet, so it skips no sequence number; a packet after a
	// sequence gap follows loss and keeps its speech.
	if !frame.leveled && frame.startOpusTicks != s.previousEnd && !lost {
		frame.speech = false
	}
	s.previousEnd = frame.endOpusTicks
	if frame.speech || s.passthrough {
		return s.addSpeech(frame)
	}
	return s.addSilence(frame)
}

func (s *OpusTranscriptStreamer) addSpeech(frame opusTranscriptFrame) error {
	gap := int64(math.MaxInt64)
	if s.haveSpeech {
		gap = frame.startOpusTicks - s.lastSpeechEnd
	}
	continuation := s.active && gap < opusTranscriptBridgeGapTicks
	if !continuation {
		if s.active {
			if err := s.finishRun(); err != nil {
				return err
			}
		}
		s.beginRun()
		paddingStart := frame.startOpusTicks - opusTranscriptPaddingTicks
		for _, silence := range s.silence {
			if silence.endOpusTicks > paddingStart {
				if err := s.emitFrame(silence); err != nil {
					return err
				}
			}
		}
	} else {
		for _, silence := range s.silence {
			if err := s.emitFrame(silence); err != nil {
				return err
			}
		}
	}
	s.silence = s.silence[:0]
	if err := s.emitFrame(frame); err != nil {
		return err
	}
	s.active = true
	s.haveSpeech = true
	s.sawSpeech = true
	s.lastSpeechEnd = frame.endOpusTicks
	return nil
}

func (s *OpusTranscriptStreamer) addSilence(frame opusTranscriptFrame) error {
	if frame.quiet {
		s.sawQuiet = true
	}
	s.silence = append(s.silence, frame)
	if s.active && frame.startOpusTicks-s.lastSpeechEnd >= opusTranscriptBridgeGapTicks {
		if err := s.finishRun(); err != nil {
			return err
		}
	}
	s.trimSilence(frame.endOpusTicks)
	return nil
}

// trimSilence keeps only the lookahead the state machine can still use. While
// a run is active it must retain the whole one-second bridge window; otherwise
// it only needs enough trailing silence to expand 150 ms of padding outward to
// one maximum-size Opus packet.
func (s *OpusTranscriptStreamer) trimSilence(now int64) {
	keep := int64(opusTranscriptPaddingTicks + 5_760)
	if s.active {
		keep = opusTranscriptBridgeGapTicks + 5_760
	}
	first := 0
	for first < len(s.silence) && s.silence[first].endOpusTicks <= now-keep {
		first++
	}
	if first > 0 {
		copy(s.silence, s.silence[first:])
		s.silence = s.silence[:len(s.silence)-first]
	}
}

func (s *OpusTranscriptStreamer) beginRun() {
	s.emitting = true
	s.emitEnd = -1
}

func (s *OpusTranscriptStreamer) finishRun() error {
	paddingEnd := s.lastSpeechEnd + opusTranscriptPaddingTicks
	for _, silence := range s.silence {
		if silence.startOpusTicks >= paddingEnd {
			break
		}
		if err := s.emitFrame(silence); err != nil {
			return err
		}
	}
	s.emitting = false
	s.emitEnd = -1
	s.active = false
	return nil
}

func (s *OpusTranscriptStreamer) emitFrame(frame opusTranscriptFrame) error {
	if !s.emitting {
		return fmt.Errorf("%w: emit outside speech run", errInvalidOpusTranscript)
	}
	if s.emitEnd >= 0 {
		if frame.startOpusTicks < s.emitEnd {
			return fmt.Errorf("%w: overlapping packet media time", errInvalidOpusTranscript)
		}
		if frame.startOpusTicks > s.emitEnd {
			fillers, err := opusTranscriptPLCPackets(s.emitEnd, frame.startOpusTicks)
			if err != nil {
				return err
			}
			for _, filler := range fillers {
				if err := s.emitPacket(filler); err != nil {
					return err
				}
			}
		}
	}
	if err := s.emitPacket(opusTranscriptOutputPacket{payload: frame.payload, startOpusTicks: frame.startOpusTicks, endOpusTicks: frame.endOpusTicks, samples: frame.samples}); err != nil {
		return err
	}
	s.emitEnd = frame.endOpusTicks
	return nil
}

func (s *OpusTranscriptStreamer) emitPacket(packet opusTranscriptOutputPacket) error {
	var batches []OpusTranscriptBatch
	if err := opusTranscriptAddPacket(&s.builder, &batches, packet); err != nil {
		return err
	}
	return s.emitBatches(batches)
}

func (s *OpusTranscriptStreamer) emitBatches(batches []OpusTranscriptBatch) error {
	for _, batch := range batches {
		if s.handler != nil {
			if err := s.handler(batch); err != nil {
				return err
			}
		}
	}
	return nil
}

// Close finishes the trailing padding and final partial batch. It does not
// fabricate the all-quiet fallback; Result tells a replayable caller whether a
// second passthrough pass is required.
func (s *OpusTranscriptStreamer) Close() (OpusTranscriptStreamResult, error) {
	if s.active {
		if err := s.finishRun(); err != nil {
			return OpusTranscriptStreamResult{}, err
		}
	}
	var batches []OpusTranscriptBatch
	if err := opusTranscriptFlushBatch(&s.builder, &batches); err != nil {
		return OpusTranscriptStreamResult{}, err
	}
	if err := s.emitBatches(batches); err != nil {
		return OpusTranscriptStreamResult{}, err
	}
	return OpusTranscriptStreamResult{SawSpeech: s.sawSpeech, SawQuiet: s.sawQuiet}, nil
}
