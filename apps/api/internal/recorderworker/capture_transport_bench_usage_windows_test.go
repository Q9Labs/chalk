//go:build windows

package recorderworker

import (
	"os/exec"
	"time"
)

func captureBenchRSS() uint64 { return 0 }

func captureBenchProcessUsage(cmd *exec.Cmd) (time.Duration, uint64) { return 0, 0 }
