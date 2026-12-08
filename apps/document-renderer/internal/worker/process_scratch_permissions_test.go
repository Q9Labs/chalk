package worker

import (
	"os"
	"path/filepath"
	"testing"
)

// A job's code runs as the renderer's own uid, so it can leave a directory it made unwritable. The boot wipe
// must still clear it; otherwise every later job in this execution environment inherits the debris.
func TestResetWritableTempClearsAnUnwritableDirectory(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores permission bits")
	}
	root := t.TempDir()
	hostile := filepath.Join(root, "hostile", "nested")
	if err := os.MkdirAll(hostile, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostile, "file"), []byte("x"), 0o400); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{hostile, filepath.Dir(hostile)} {
		if err := os.Chmod(dir, 0o500); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { _ = os.Chmod(filepath.Dir(hostile), 0o700); _ = os.Chmod(hostile, 0o700) })

	if err := resetWritableTemp(root); err != nil {
		t.Fatalf("boot wipe failed: %v", err)
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("boot wipe left %d entries", len(entries))
	}
}
