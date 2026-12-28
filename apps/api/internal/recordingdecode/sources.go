package recordingdecode

import (
	"context"
	"runtime"

	"golang.org/x/sync/errgroup"
)

type decodedSource struct {
	source          Source
	discontinuities []Discontinuity
}

// decodeSources decodes every source and keeps the results in the order of
// states. Each video is checked by its own single-threaded FFmpeg, so one per
// core keeps every core busy.
func decodeSources(ctx context.Context, states []*sourceState, decode func(context.Context, *sourceState) (decodedSource, error)) ([]decodedSource, error) {
	decoded := make([]decodedSource, len(states))
	group, groupContext := errgroup.WithContext(ctx)
	group.SetLimit(runtime.NumCPU())
	for index, state := range states {
		group.Go(func() (err error) {
			if err := groupContext.Err(); err != nil {
				return err
			}
			decoded[index], err = decode(groupContext, state)
			return err
		})
	}
	return decoded, group.Wait()
}
