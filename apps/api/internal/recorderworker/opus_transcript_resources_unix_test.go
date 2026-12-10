//go:build unix

package recorderworker

import (
	"runtime"
	"syscall"
)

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
