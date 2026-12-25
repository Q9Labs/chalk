// Package faintvoice decides which voices are too quiet to hear and how much
// to raise them. It is the SDK's rule for the voices of a live call, with the
// same numbers. contract/schema/faint-voice-v1.json holds both to them.
package faintvoice

import (
	"math"
	"slices"
)

// Levels are in dB on the scale of WebRTC's totalAudioEnergy, where a normal
// voice reads about -11. Rates are dB per second.
const (
	Faint         = -25.0
	Target        = -13.0
	Enough        = -20.0
	MaxRaise      = 30.0
	Up            = 3.0
	Down          = 12.0
	VoicedPackets = 30
	Floor         = -60.0
	Spread        = 3.0
	Needed        = 5
	Memory        = 60
)

// Second is one second of a voice.
type Second struct {
	Packets int
	Level   float64
}

// Voiced says whether somebody spoke. A silent microphone sends almost no packets.
func (s Second) Voiced() bool {
	return s.Packets >= VoicedPackets && s.Level > Floor
}

// Policy follows one voice, second by second.
type Policy struct {
	heard []float64
	raise float64
}

// Observe takes the next second and returns the raise it needs, in dB. A normal
// voice, silence and a steady noise need 0.
func (p *Policy) Observe(second Second) float64 {
	voiced := second.Voiced()
	if voiced {
		p.heard = append(p.heard, second.Level)
		if len(p.heard) > Memory {
			p.heard = p.heard[1:]
		}
	}
	next := p.wanted()
	// Someone who suddenly speaks up is turned down at once, not once the memory has moved.
	if voiced && (second.Level > Enough || second.Level+p.raise > Target+6) {
		next = min(next, max(0, Target-second.Level))
	}
	switch {
	case next < p.raise:
		p.raise = max(next, p.raise-Down)
	case voiced:
		p.raise = min(next, p.raise+Up)
	}
	return p.raise
}

// IsFaint reports whether the voice is faint, by its last seconds of speech.
func (p *Policy) IsFaint() bool {
	loud, known := p.loud()
	return known && loud < Faint
}

func (p *Policy) wanted() float64 {
	loud, known := p.loud()
	if !known || loud > Enough || (loud >= Faint && p.raise == 0) {
		return 0
	}
	return min(MaxRaise, Target-loud)
}

// loud is the 90th percentile of the remembered seconds, once they are enough
// and move the way a voice does.
func (p *Policy) loud() (float64, bool) {
	if len(p.heard) < Needed {
		return 0, false
	}
	sorted := slices.Sorted(slices.Values(p.heard))
	at := func(share float64) float64 { return sorted[int(math.Floor(share*float64(len(sorted)-1)))] }
	return at(0.9), at(0.9)-at(0.1) >= Spread
}
