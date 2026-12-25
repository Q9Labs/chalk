package recorderworker

import (
	"errors"
	"fmt"
	"syscall"
)

// takeHostLock binds an abstract Unix socket, which exists once per network namespace and has no file: the recorder beside
// an SFU runs in the host's namespace, so every container there sees the same one. The kernel frees it with the last
// descriptor, which nothing here closes or hands on, so it is free exactly when the process is dead.
func takeHostLock(name string) error {
	socket, err := syscall.Socket(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("open host lock: %w", err)
	}
	if err := syscall.Bind(socket, &syscall.SockaddrUnix{Name: "@" + name}); err != nil {
		_ = syscall.Close(socket)
		if errors.Is(err, syscall.EADDRINUSE) {
			return errHostLockHeld
		}
		return fmt.Errorf("take host lock: %w", err)
	}
	return nil
}
