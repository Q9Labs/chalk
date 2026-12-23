package captionworker

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"sync/atomic"
	"time"

	"github.com/pion/opus"

	"github.com/q9labs/chalk/apps/api/internal/livecaptions"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

const (
	chunkInterval = 100 * time.Millisecond
	chunkSamples  = SampleRate / 10
	// keptChunks of audio from before a speaker was heard go to the provider first, so it gets the first word whole.
	keptChunks = 5
	// silentChunks after the last word close the paid stream.
	silentChunks = 50
	// longestPacket is the longest an Opus packet can be, 120 ms.
	longestPacket = SampleRate * 120 / 1000
	// waitingPackets is one second of audio a speaker may hold before new packets are dropped.
	waitingPackets = 50
	// waitingChunks is how far a provider may fall behind before its stream is given up.
	waitingChunks = 50
)

// speaker captions one microphone. It pays a provider only while somebody talks.
type speaker struct {
	participantID utilities.ID
	packets       chan []byte
	languages     func() []livecaptions.Language
	provider      *guardedProvider
	outbox        *outbox
	logger        *slog.Logger

	// callContext outlives the speaker, so the last phrase still arrives after the microphone closed.
	callContext context.Context
	streams     []*stream
}

// stream is one open Transcribe call.
type stream struct {
	id     int64
	target livecaptions.Language
	audio  chan []byte
	ended  chan struct{}
	// original marks the one stream of the speaker whose original words are shown.
	original atomic.Bool
	phrases  int
}

func (s *speaker) run(ctx context.Context) error {
	defer s.closeStreams()
	decoder, err := opus.NewDecoderWithOutput(SampleRate, 1)
	if err != nil {
		return fmt.Errorf("create Opus decoder: %w", err)
	}
	volume := newLeveller()
	decoded := make([]int16, longestPacket)
	var pending []int16
	var kept [][]byte
	silent := silentChunks
	tick := time.NewTicker(chunkInterval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case packet, open := <-s.packets:
			if !open {
				return nil
			}
			// A damaged packet costs 20 ms of sound, which is not worth ending the captions for.
			if count, err := decoder.DecodeToInt16(packet, decoded); err == nil {
				pending = append(pending, decoded[:count]...)
			}
		case <-tick.C:
			// A muted microphone sends nothing, and the provider needs to hear that silence to end the phrase.
			if len(pending) == 0 {
				pending = append(pending, make([]int16, chunkSamples)...)
			}
			if volume.level(pending) {
				silent = 0
			} else {
				silent++
			}
			chunk := encodePCM(pending)
			pending = pending[:0]
			if silent >= silentChunks {
				silent = silentChunks
				s.closeStreams()
			} else {
				s.openStreams(kept)
				s.send(chunk)
			}
			kept = append(kept, chunk)
			kept = kept[max(0, len(kept)-keptChunks):]
		}
	}
}

// openStreams keeps one stream per translation in use. The original words come
// with every translation, so they need a stream of their own only when nobody
// reads a translation.
func (s *speaker) openStreams(kept [][]byte) {
	targets := slices.DeleteFunc(slices.Clone(s.languages()), func(language livecaptions.Language) bool { return language == livecaptions.Original })
	if len(targets) == 0 {
		targets = []livecaptions.Language{livecaptions.Original}
	}
	s.keepStreams(func(open *stream) bool {
		select {
		case <-open.ended:
			return false
		default:
			return slices.Contains(targets, open.target)
		}
	})
	for _, target := range targets {
		if slices.ContainsFunc(s.streams, func(open *stream) bool { return open.target == target }) {
			continue
		}
		opened := &stream{target: target, audio: make(chan []byte, waitingChunks+keptChunks), ended: make(chan struct{})}
		if !s.provider.start(s.callContext, opened, s.hear, s.outbox.unavailable) {
			continue
		}
		for _, chunk := range kept {
			opened.audio <- chunk
		}
		s.streams = append(s.streams, opened)
	}
	for i, open := range s.streams {
		open.original.Store(i == 0)
	}
}

func (s *speaker) send(chunk []byte) {
	s.keepStreams(func(open *stream) bool {
		select {
		case open.audio <- chunk:
			return true
		default:
			s.logger.Warn("captions provider fell behind, starting again", "target", string(open.target))
			return false
		}
	})
}

func (s *speaker) closeStreams() {
	s.keepStreams(func(*stream) bool { return false })
}

func (s *speaker) keepStreams(keep func(*stream) bool) {
	s.streams = slices.DeleteFunc(s.streams, func(open *stream) bool {
		if keep(open) {
			return false
		}
		close(open.audio)
		return true
	})
}

func (s *speaker) hear(from *stream, phrase Phrase) {
	line := livecaptions.Line{ID: fmt.Sprintf("%d.%d", from.id, from.phrases), ParticipantID: s.participantID, Final: phrase.Final}
	if from.original.Load() && phrase.Original != "" {
		line.Language, line.Text = livecaptions.Original, phrase.Original
		s.outbox.add(line)
	}
	if from.target != livecaptions.Original && phrase.Translated != "" {
		line.Language, line.Text = from.target, phrase.Translated
		s.outbox.add(line)
	}
	if phrase.Final {
		from.phrases++
	}
}
