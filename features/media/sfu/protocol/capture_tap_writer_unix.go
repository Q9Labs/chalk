//go:build !windows

package protocol

import (
	"errors"
	"fmt"
	"net"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// captureTapSocketFD extracts the raw fd for writev. SyscallConn only borrows
// the fd inside the callback; copying it out is safe because the writer owns
// the connection for its whole lifetime and closes it last.
func captureTapWaitWritable(fd int, timeout time.Duration) {
	_, _ = unix.Poll([]unix.PollFd{{Fd: int32(fd), Events: unix.POLLOUT}}, int(timeout/time.Millisecond))
}

func captureTapSocketFD(conn *net.UnixConn) (int, error) {
	raw, err := conn.SyscallConn()
	if err != nil {
		return 0, fmt.Errorf("capture tap raw connection: %w", err)
	}
	var fd int
	var controlErr error
	if err := raw.Control(func(rawFD uintptr) { fd = int(rawFD) }); err != nil {
		return 0, fmt.Errorf("capture tap fd control: %w", err)
	}
	if controlErr != nil {
		return 0, controlErr
	}
	// writev uses the descriptor directly, outside netpoll. Make the non-blocking
	// contract explicit even though Go's network sockets normally already are.
	if err := unix.SetNonblock(fd, true); err != nil {
		return 0, fmt.Errorf("capture tap nonblocking fd: %w", err)
	}
	return fd, nil
}

func writeCaptureTapv(fd int, _ *net.UnixConn, iovs [][]byte) (int, error) {
	for {
		n, err := unix.Writev(fd, iovs)
		if err == syscall.EINTR {
			continue
		}
		return n, err
	}
}

func captureTapWouldBlock(err error) bool {
	return err != nil && (errors.Is(err, syscall.EAGAIN) || errors.Is(err, syscall.EWOULDBLOCK))
}
