//go:build !unix

package recorderworker

import (
	"context"
	"os/exec"
	"time"
)

// Child CPU time and peak RSS are measured only on Unix; elsewhere these report zero.
func runMeasuredCommand(ctx context.Context, name string, args ...string) (time.Duration, error) {
	return 0, exec.CommandContext(ctx, name, args...).Run()
}

func opusTranscriptPeakRSSMiB() float64 { return 0 }
