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
