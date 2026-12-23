// Package livecaptions passes captions from the caption worker beside an SFU
// to the participants who asked to read them. It is a prototype: it works only
// in the Spaces an operator lists, and it keeps no caption text.
package livecaptions

import (
	"errors"
	"slices"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// Language is what one viewer reads: the words as spoken, or a translation.
type Language string

const (
	Original Language = "original"
	English  Language = "en"
	Urdu     Language = "ur"
	Arabic   Language = "ar"
)

func (l Language) Valid() bool {
	return slices.Contains([]Language{Original, English, Urdu, Arabic}, l)
}

var (
	ErrOff         = errors.New("live captions are off for this Space")
	ErrUnknownCall = errors.New("no viewer of this call is served by this caption worker")
)

// Microphone names one published microphone on the SFU capture tap.
type Microphone struct {
	ParticipantID utilities.ID `json:"participant_id"`
	Owner         string       `json:"owner"`
	Track         string       `json:"track"`
}

// Call is one running call that somebody is reading captions in.
type Call struct {
	TenantID    utilities.ID `json:"tenant_id"`
	EpisodeID   utilities.ID `json:"episode_id"`
	Languages   []Language   `json:"languages"`
	Microphones []Microphone `json:"microphones"`
}

// Line is the current text of one phrase in one language. The worker sends the
// same ID again as the phrase grows, so a reader replaces what it showed.
type Line struct {
	ID            string       `json:"id"`
	ParticipantID utilities.ID `json:"participant_id"`
	Language      Language     `json:"language"`
	Text          string       `json:"text"`
	Final         bool         `json:"final"`
}

// Update is what the worker reports for one call. Unavailable means the speech
// provider refused or broke, so viewers can be told instead of left waiting.
type Update struct {
	EpisodeID   utilities.ID `json:"episode_id"`
	Lines       []Line       `json:"lines,omitempty"`
	Unavailable bool         `json:"unavailable,omitempty"`
}
