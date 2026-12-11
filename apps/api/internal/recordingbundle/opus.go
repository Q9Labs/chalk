package recordingbundle

import "errors"

// OpusPacketSamples returns the number of 48 kHz samples represented by one
// RTP Opus payload, including every frame packed into that payload.
func OpusPacketSamples(payload []byte) (uint64, error) {
	if len(payload) == 0 {
		return 0, errors.New("empty payload")
	}
	configuration := payload[0] >> 3
	var samplesPerFrame uint64
	switch {
	case configuration < 12:
		samplesPerFrame = []uint64{480, 960, 1_920, 2_880}[configuration%4]
	case configuration < 16:
		samplesPerFrame = []uint64{480, 960}[configuration%2]
	default:
		samplesPerFrame = []uint64{120, 240, 480, 960}[configuration%4]
	}
	var frameCount uint64
	switch payload[0] & 0x03 {
	case 0:
		frameCount = 1
	case 1, 2:
		frameCount = 2
	case 3:
		if len(payload) < 2 {
			return 0, errors.New("missing frame count")
		}
		frameCount = uint64(payload[1] & 0x3f)
		if frameCount == 0 {
			return 0, errors.New("zero frame count")
		}
	}
	samples := samplesPerFrame * frameCount
	if samples == 0 || samples > 5_760 {
		return 0, errors.New("packet exceeds 120 milliseconds")
	}
	return samples, nil
}

// OpusConcealmentFrame is one TOC-only Opus payload and the 48 kHz samples it covers.
type OpusConcealmentFrame struct {
	Payload []byte
	Samples int64
}

// opusConcealmentFrames are TOC-only payloads, largest first. A TOC-only payload is a
// zero-length frame, which an Ogg Opus decoder conceals as lost audio for the frame's
// length. Their payloads are shared and must not be changed.
var opusConcealmentFrames = []OpusConcealmentFrame{
	{Payload: []byte{0xf8}, Samples: 960},
	{Payload: []byte{0xf0}, Samples: 480},
	{Payload: []byte{0xe8}, Samples: 240},
	{Payload: []byte{0xe0}, Samples: 120},
}

// OpusConcealment covers ticks of missing 48 kHz audio with TOC-only Opus payloads, so a
// gap such as DTX silence decodes to exactly its own length. ok is false unless ticks is
// a positive whole number of 2.5 ms frames.
func OpusConcealment(ticks int64) (frames []OpusConcealmentFrame, ok bool) {
	if ticks <= 0 || ticks%120 != 0 {
		return nil, false
	}
	frames = make([]OpusConcealmentFrame, 0, ticks/960+3)
	for _, frame := range opusConcealmentFrames {
		for ; ticks >= frame.Samples; ticks -= frame.Samples {
			frames = append(frames, frame)
		}
	}
	return frames, true
}
