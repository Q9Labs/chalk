//go:build !unix

package postgres

import "net"

// serverSpoke cannot look at the socket here, so a ping decides every time.
func serverSpoke(net.Conn) bool { return true }
