//go:build unix

package recorderworker

import (
	"context"
	"os/exec"
	"runtime"
	"syscall"
	"time"
)

func runMeasuredCommand(ctx context.Context, name string, args ...string) (time.Duration, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	if err := cmd.Run(); err != nil {
		return 0, err
	}
	usage, ok := cmd.ProcessState.SysUsage().(*syscall.Rusage)
	if !ok {
		return 0, nil
	}
	return timevalDuration(usage.Utime) + timevalDuration(usage.Stime), nil
}

func timevalDuration(value syscall.Timeval) time.Duration {
	return time.Duration(value.Sec)*time.Second + time.Duration(value.Usec)*time.Microsecond
}

func opusTranscriptPeakRSSMiB() float64 {
	var usage syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &usage); err != nil {
		return 0
	}
	// Linux reports KiB while macOS reports bytes; normalize both to MiB.
	if runtime.GOOS == "linux" {
		return float64(usage.Maxrss) / 1024
	}
	return float64(usage.Maxrss) / (1024 * 1024)
}
