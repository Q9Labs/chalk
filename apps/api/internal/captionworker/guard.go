package captionworker

import (
	"context"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// maximumStreams bounds what one worker can spend at once. It is also Soniox's default limit.
	maximumStreams = 10
	// refusalPause keeps a refusing provider, such as one with no credit left, from being asked on every word.
	refusalPause = 30 * time.Second
)

// guardedProvider limits the open streams and rests a provider that fails.
type guardedProvider struct {
	provider Provider
	logger   *slog.Logger
	slots    chan struct{}
	lastID   atomic.Int64

	mu         sync.Mutex
	restsUntil time.Time
}

func newGuardedProvider(provider Provider, logger *slog.Logger) *guardedProvider {
	guarded := &guardedProvider{provider: provider, logger: logger, slots: make(chan struct{}, maximumStreams)}
	// A restarted worker must not reuse the caption IDs a viewer still shows.
	guarded.lastID.Store(time.Now().UnixMilli())
	return guarded
}

// start opens the stream in the background, or reports false when the provider rests or every slot is taken.
func (g *guardedProvider) start(ctx context.Context, opened *stream, heard func(*stream, Phrase), failed func()) bool {
	if g.rests() {
		return false
	}
	select {
	case g.slots <- struct{}{}:
	default:
		return false
	}
	opened.id = g.lastID.Add(1)
	go func() {
		defer func() { <-g.slots }()
		defer close(opened.ended)
		started := time.Now()
		err := g.provider.Transcribe(ctx, opened.target, opened.audio, func(phrase Phrase) { heard(opened, phrase) })
		// The provider charges for the whole time a stream is open, so this line adds up to the bill.
		attributes := []any{"stream", opened.id, "target", string(opened.target), "seconds", time.Since(started).Seconds(), "phrases", opened.phrases}
		if err == nil || ctx.Err() != nil {
			g.logger.Info("captions stream closed", attributes...)
			return
		}
		g.logger.Warn("captions provider failed, the call goes on without captions", append(attributes, "error", err)...)
		g.rest()
		failed()
	}()
	return true
}

func (g *guardedProvider) rests() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return time.Now().Before(g.restsUntil)
}

func (g *guardedProvider) rest() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.restsUntil = time.Now().Add(refusalPause)
}
