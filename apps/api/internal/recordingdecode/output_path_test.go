package recordingdecode

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The refusals must come from the name alone, so they are the same on Linux and Windows.
func TestStoredMediaPathStaysInsideItsFolder(t *testing.T) {
	root := filepath.Join(t.TempDir(), "decoded")
	if err := os.MkdirAll(filepath.Join(root, "media"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{filepath.Join(root, "mix.wav"), filepath.Join(root, "media", "track.wav"), filepath.Join(root, "..", "outside.wav")} {
		if err := os.WriteFile(file, []byte("media"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	size, checksum, err := fileFacts(filepath.Join(root, "mix.wav"))
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"mix.wav", "media/track.wav"} {
		if err := validateRelativeOutput(root, name, size, checksum); err != nil {
			t.Errorf("%q was refused: %v", name, err)
		}
	}
	for reason, names := range map[string][]string{
		"parent folder":   {"..", "../outside.wav", "media/../../outside.wav", "media/../mix.wav", "media/.."},
		"absolute path":   {"/mix.wav", "//server/share/mix.wav", filepath.Join(root, "mix.wav"), filepath.ToSlash(filepath.Join(root, "mix.wav"))},
		"drive letter":    {"C:/mix.wav", "C:mix.wav", "c:", "media/C:/mix.wav", "mix.wav:stream"},
		"backslash":       {`media\track.wav`, `..\outside.wav`, `media\..\..\outside.wav`, `C:\mix.wav`, `\mix.wav`, `\\server\share\mix.wav`},
		"not a file name": {"", ".", "./mix.wav", "media//track.wav", "media/", "media/./track.wav"},
	} {
		t.Run(reason, func(t *testing.T) {
			for _, name := range names {
				err := validateRelativeOutput(root, name, size, checksum)
				if err == nil || !strings.Contains(err.Error(), "unsafe decoded media path") {
					t.Errorf("%q: err=%v, want it refused as an unsafe path", name, err)
				}
			}
		})
	}
}
