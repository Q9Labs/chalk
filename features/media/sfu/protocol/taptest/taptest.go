// Package taptest gives capture tap tests a place for their Unix socket.
package taptest

import (
	"os"
	"runtime"
	"testing"
)

// SocketDir makes a private directory for a capture tap socket and removes it
// when the test ends. A socket path must fit sun_path (104 bytes on macOS),
// and the macOS temp dir under /var/folders leaves little room, so Unix
// systems use /tmp. Windows has no /tmp, and its temp dir is short enough.
func SocketDir(t testing.TB, prefix string) string {
	t.Helper()
	root := "/tmp"
	if runtime.GOOS == "windows" {
		root = ""
	}
	dir, err := os.MkdirTemp(root, prefix)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}
