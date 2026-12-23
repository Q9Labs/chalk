package captionworker

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/livecaptions"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// gatherTime is how long lines gather before they leave together. A growing phrase
// changes several times a second, and only its newest text is worth sending.
const gatherTime = 150 * time.Millisecond

// outbox holds the caption lines of one call until they are sent.
type outbox struct {
	mu      sync.Mutex
	pending livecaptions.Update
	ready   chan struct{}
}

func newOutbox(episodeID utilities.ID) *outbox {
	return &outbox{pending: livecaptions.Update{EpisodeID: episodeID}, ready: make(chan struct{}, 1)}
}

func (o *outbox) add(line livecaptions.Line) {
	o.change(func(pending *livecaptions.Update) {
		older := slices.IndexFunc(pending.Lines, func(other livecaptions.Line) bool { return other.ID == line.ID && other.Language == line.Language })
		if older >= 0 {
			pending.Lines[older] = line
			return
		}
		pending.Lines = append(pending.Lines, line)
	})
}

func (o *outbox) unavailable() {
	o.change(func(pending *livecaptions.Update) { pending.Unavailable = true })
}

func (o *outbox) change(apply func(*livecaptions.Update)) {
	o.mu.Lock()
	apply(&o.pending)
	o.mu.Unlock()
	select {
	case o.ready <- struct{}{}:
	default:
	}
}

func (o *outbox) take() livecaptions.Update {
	o.mu.Lock()
	defer o.mu.Unlock()
	taken := o.pending
	o.pending = livecaptions.Update{EpisodeID: taken.EpisodeID}
	return taken
}

// send delivers what gathers until ctx ends. A caption that cannot be delivered now is stale a moment
// later, so it is dropped instead of retried.
func (o *outbox) send(ctx context.Context, publish func(context.Context, livecaptions.Update)) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-o.ready:
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(gatherTime):
		}
		publish(ctx, o.take())
	}
}
