package media

import "time"

// Levels are RFC 6464: -dBov, so a larger number is quieter. Silence is 127.
const (
	// voicedLevel is the quietest level that always counts as speech.
	voicedLevel = 50
	// faintLevel is the quietest speech of a microphone that never gets as loud as voicedLevel, as
	// some tablets send a voice. Such speech has to stand out from the microphone's own background.
	faintLevel = 65
	// quietBackground is the lowest a background is taken to be, so a noise that starts after digital
	// silence is recognized within seconds.
	quietBackground = 75
	// backgroundMargin is how far above its background a faint sound is speech.
	backgroundMargin = 10
	// backgroundRise is how many dB a packet lets the background climb: 2 dB in a second of 20 ms packets.
	// A voice falls back to its background between words and a fan does not.
	backgroundRise = 0.04
	// faintRun is how many more packets have to stand out than not, so a click is no speech: 100 ms.
	faintRun = 5
	// loudMemory is how long a microphone that was heard at a normal level is held to voicedLevel.
	loudMemory = 5 * time.Minute
)

// speech decides which packets of one microphone carry speech. The layer's reader owns it.
type speech struct {
	background float64 // the microphone's level between words
	loudAt     int64   // the last packet at voicedLevel or louder, monotonic, or 0
	run        int     // faint packets that stood out from the background, less those that did not
}

// heard reports whether a packet with this audio level extension, arriving at at, carries speech.
func (s *speech) heard(extension byte, at int64) bool {
	level := float64(extension & 0x7f)
	s.background = max(min(level, quietBackground), s.background-backgroundRise)
	if level <= voicedLevel {
		s.loudAt = at
		return true
	}
	usuallyLoud := s.loudAt != 0 && at-s.loudAt < int64(loudMemory)
	if usuallyLoud || level > faintLevel || s.background-level < backgroundMargin {
		s.run = max(s.run-1, 0)
		return false
	}
	s.run = min(s.run+1, 2*faintRun)
	return s.run >= faintRun
}
