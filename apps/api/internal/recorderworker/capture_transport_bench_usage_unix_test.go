//go:build !windows

package recorderworker

import (
	"os/exec"
	"runtime"
	"syscall"
	"time"
)

func captureBenchRSS() uint64 {
	var usage syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &usage); err != nil {
		return 0
	}
	if runtime.GOOS == "darwin" {
		return uint64(usage.Maxrss)
	}
	return uint64(usage.Maxrss) * 1024
}

func captureBenchProcessUsage(cmd *exec.Cmd) (time.Duration, uint64) {
	usage, ok := cmd.ProcessState.SysUsage().(*syscall.Rusage)
	if !ok || usage == nil {
		return 0, 0
	}
	cpu := time.Duration((int64(usage.Utime.Sec)+int64(usage.Stime.Sec))*int64(time.Second) + (int64(usage.Utime.Usec)+int64(usage.Stime.Usec))*int64(time.Microsecond))
	rss := uint64(usage.Maxrss)
	if runtime.GOOS != "darwin" {
		rss *= 1024
	}
	return cpu, rss
}
