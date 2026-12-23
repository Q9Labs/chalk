package captionworker

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/livecaptions"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

const (
	workInterval = time.Second
	// workTrust is how long the last answer about who reads captions still counts when the API is silent.
	workTrust = 15 * time.Second
)

// Control is the API as the caption worker sees it.
type Control interface {
	Work(ctx context.Context) ([]livecaptions.Call, error)
	Publish(ctx context.Context, update livecaptions.Update) error
}

type Worker struct {
	Control  Control
	Provider Provider
	// TapPath is the capture tap socket of the SFU on this host.
	TapPath string
	Logger  *slog.Logger
}

type runningCall struct {
	*captionedCall
	stop context.CancelFunc
}

// Run captions the calls the API lists until ctx ends.
func (w Worker) Run(ctx context.Context) {
	provider := newGuardedProvider(w.Provider, w.Logger)
	running := map[utilities.ID]runningCall{}
	var active sync.WaitGroup
	defer active.Wait()
	defer func() {
		for _, call := range running {
			call.stop()
		}
	}()
	answered := time.Now()
	tick := time.NewTicker(workInterval)
	defer tick.Stop()
	for {
		calls, err := w.Control.Work(ctx)
		switch {
		case err == nil:
			answered = time.Now()
			w.follow(ctx, provider, running, calls, &active)
		case ctx.Err() != nil:
			return
		default:
			w.Logger.Warn("captions could not ask the API for work", "error", err)
			// Without an answer nobody is known to read, and an open stream costs money.
			if time.Since(answered) > workTrust {
				w.follow(ctx, provider, running, nil, &active)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (w Worker) follow(ctx context.Context, provider *guardedProvider, running map[utilities.ID]runningCall, calls []livecaptions.Call, active *sync.WaitGroup) {
	wanted := map[utilities.ID]bool{}
	for _, call := range calls {
		wanted[call.EpisodeID] = true
		if current, ok := running[call.EpisodeID]; ok {
			current.update(call)
			continue
		}
		callContext, stop := context.WithCancel(ctx)
		logger := w.Logger.With("episode_id", call.EpisodeID.String())
		started := &captionedCall{tapPath: w.TapPath, provider: provider, outbox: newOutbox(call.EpisodeID), logger: logger, call: call}
		running[call.EpisodeID] = runningCall{captionedCall: started, stop: stop}
		active.Go(func() { started.run(callContext) })
		active.Go(func() {
			started.outbox.send(callContext, func(ctx context.Context, update livecaptions.Update) {
				if err := w.Control.Publish(ctx, update); err != nil && !errors.Is(err, livecaptions.ErrUnknownCall) && ctx.Err() == nil {
					logger.Warn("captions could not be delivered", "error", err)
				}
			})
		})
		logger.Info("captions started")
	}
	for episodeID, call := range running {
		if !wanted[episodeID] {
			call.stop()
			delete(running, episodeID)
			call.logger.Info("captions stopped, nobody reads them")
		}
	}
}
