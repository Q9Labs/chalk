//go:build windows

package protocol

import (
	"bytes"
	"net"
	"time"
)

func captureTapSocketFD(_ *net.UnixConn) (int, error) { return -1, nil }

func captureTapWaitWritable(_ int, timeout time.Duration) {
	timer := time.NewTimer(timeout)
	<-timer.C
}

func writeCaptureTapv(_ int, conn *net.UnixConn, iovs [][]byte) (int, error) {
	return conn.Write(bytes.Join(iovs, nil))
}

func captureTapWouldBlock(error) bool { return false }
