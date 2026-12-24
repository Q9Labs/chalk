// Package systemdnotify tells systemd that a Type=notify service is ready.
package systemdnotify

import (
	"fmt"
	"net"
	"os"
	"strings"
)

// Ready reports readiness on NOTIFY_SOCKET. Outside systemd the variable is unset and it does nothing.
func Ready() error {
	endpoint := os.Getenv("NOTIFY_SOCKET")
	if endpoint == "" {
		return nil
	}
	if strings.HasPrefix(endpoint, "@") {
		endpoint = "\x00" + endpoint[1:]
	}
	conn, err := net.DialUnix("unixgram", nil, &net.UnixAddr{Name: endpoint, Net: "unixgram"})
	if err != nil {
		return fmt.Errorf("connect to systemd notification socket: %w", err)
	}
	defer conn.Close()
	if _, err := conn.Write([]byte("READY=1")); err != nil {
		return fmt.Errorf("write systemd readiness notification: %w", err)
	}
	return nil
}
