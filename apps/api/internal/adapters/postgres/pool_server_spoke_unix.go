//go:build unix

package postgres

import (
	"errors"
	"net"
	"syscall"
)

// serverSpoke reports whether something from the server waits unread, be it a message or the end of the
// connection. It takes one system call and no wait. When it cannot tell, it says yes and a ping decides.
func serverSpoke(conn net.Conn) bool {
	if secure, ok := conn.(interface{ NetConn() net.Conn }); ok {
		conn = secure.NetConn()
	}
	socket, ok := conn.(syscall.Conn)
	if !ok {
		return true
	}
	raw, err := socket.SyscallConn()
	if err != nil {
		return true
	}
	spoke := true
	// Control and not Read: Read waits for a read already under way, and pgx can leave one open on an idle
	// connection after a slow write. That one waits for the server, so the look would never end.
	if err := raw.Control(func(fd uintptr) {
		_, _, err := syscall.Recvfrom(int(fd), make([]byte, 1), syscall.MSG_PEEK|syscall.MSG_DONTWAIT)
		spoke = !errors.Is(err, syscall.EAGAIN)
	}); err != nil {
		return true
	}
	return spoke
}
