// Package captionworker turns the microphones of a live call into captions. It
// runs in its own process beside an SFU and only reads a copy of the audio, so
// nothing it does can disturb the call.
package captionworker

import (
	"context"

	"github.com/q9labs/chalk/apps/api/internal/livecaptions"
)

// SampleRate is the rate of the mono 16-bit little-endian audio a Provider reads.
const SampleRate = 16_000

// Phrase is the current text of the phrase being spoken. A provider reports it
// again as it hears more, and once with Final when the phrase is over.
type Phrase struct {
	Original string
	// Translated is the phrase in the stream's target language, and means nothing without one.
	Translated string
	Final      bool
}

// Provider is a speech service that hears one speaker.
type Provider interface {
	// Transcribe holds one paid stream open until audio closes and the last phrase
	// arrived. target is the language to translate into, or livecaptions.Original
	// for none. An error means the service refused the stream or broke it.
	Transcribe(ctx context.Context, target livecaptions.Language, audio <-chan []byte, heard func(Phrase)) error
}
