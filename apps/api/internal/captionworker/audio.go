package captionworker

import (
	"encoding/binary"
	"math"
)

const (
	// A quiet microphone loses words, so speech is raised toward this level. Loud speech is left alone.
	speechTarget = 0.1 // -20 dBFS
	maximumGain  = 20  // 26 dB
	gainStep     = 0.3

	// A chunk is speech when it is louder than quietestSpeech and clearly above the room's own noise.
	quietestSpeech = 0.002 // -54 dBFS
	quietestNoise  = quietestSpeech / 10
	aboveNoise     = 3     // 10 dB
	noiseRise      = 1.012 // about 1 dB a second
)

// leveller raises a quiet speaker and tells speech from the noise of the room.
type leveller struct {
	noise float64
	gain  float64
}

func newLeveller() *leveller {
	return &leveller{noise: quietestNoise, gain: 1}
}

// level changes samples in place and reports whether they hold speech.
func (l *leveller) level(samples []int16) bool {
	loudness := rootMeanSquare(samples)
	speech := loudness > quietestSpeech && loudness > l.noise*aboveNoise
	// The room's noise is the quietest recent sound. It follows a drop at once and climbs slowly, so a
	// sentence does not count as noise and a fan that starts does after a while.
	l.noise = max(min(l.noise*noiseRise, loudness), quietestNoise)
	if speech {
		wanted := min(max(speechTarget/loudness, 1), maximumGain)
		l.gain += (wanted - l.gain) * gainStep
	}
	for i, sample := range samples {
		samples[i] = int16(min(max(float64(sample)*l.gain, math.MinInt16), math.MaxInt16))
	}
	return speech
}

func rootMeanSquare(samples []int16) float64 {
	if len(samples) == 0 {
		return 0
	}
	var sum float64
	for _, sample := range samples {
		value := float64(sample) / -math.MinInt16
		sum += value * value
	}
	return math.Sqrt(sum / float64(len(samples)))
}

func encodePCM(samples []int16) []byte {
	encoded := make([]byte, 0, len(samples)*2)
	for _, sample := range samples {
		encoded = binary.LittleEndian.AppendUint16(encoded, uint16(sample))
	}
	return encoded
}
