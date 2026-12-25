package media

import (
	"math"
	"sync/atomic"
)

const (
	// voiceActivity is the RFC 6464 bit a sender sets on a packet that carries voice. An Opus
	// encoder with DTX leaves it off the keep-alives it sends while nobody speaks.
	voiceActivity = 0x80
	// spokenPackets is how much voice, one second of it, makes a level worth writing.
	spokenPackets = 50
	// fullScale is the power of a 0 dBov packet in the sum. An hour of them still fits.
	fullScale = 1 << 40
)

// levelPower is the power of each RFC 6464 level, which counts down in dB from 0 dBov.
var levelPower = func() (power [128]uint64) {
	for level := range power {
		power[level] = uint64(fullScale * math.Pow(10, -float64(level)/10))
	}
	return power
}()

// voiceLevel sums how loud a microphone's voice packets were since the last media event. The
// layer's reader adds to it and the event takes it. It keeps two numbers and never any sound.
type voiceLevel struct {
	packets, power atomic.Uint64
}

// add counts one packet's audio level extension.
func (v *voiceLevel) add(extension byte) {
	if extension&voiceActivity != 0 {
		v.power.Add(levelPower[extension&^voiceActivity])
		v.packets.Add(1)
	}
}

// voiceLevel takes the average loudness of the voice the publication sent since the last call, in
// dBov. It is false when there was less than a second of voice to measure.
func (p *publication) voiceLevel() (float64, bool) {
	var packets, power uint64
	for index := range p.layers {
		if layer := p.layers[index].Load(); layer != nil {
			packets += layer.voice.packets.Swap(0)
			power += layer.voice.power.Swap(0)
		}
	}
	if packets < spokenPackets || power == 0 {
		return 0, false
	}
	return round2(10 * math.Log10(float64(power)/float64(packets)/fullScale)), true
}
