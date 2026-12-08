package worker

import (
	"fmt"
	"os"
	"path/filepath"
)

const rendererScratchRoot = "/tmp/chalk-renderer"
const lambdaTempRoot = "/tmp"

// ResetRendererScratch runs once when the runtime process boots. Lambda may
// preserve /tmp for a reused execution environment, so no renderer scratch may
// survive from a previous job or runtime.
func ResetRendererScratch() error {
	if err := os.RemoveAll(rendererScratchRoot); err != nil {
		return fmt.Errorf("wipe renderer scratch area: %w", err)
	}
	return nil
}

// ResetWritableTemp wipes the Lambda execution environment's writable temp
// entries at boot. It is only for Lambda startup; local renderers keep their
// host temp directory unchanged.
func ResetWritableTemp() error {
	return resetWritableTemp(lambdaTempRoot)
}

func resetWritableTemp(root string) error {
	return resetWritableTempRemoving(root, removeAllOwned)
}

// removeAllOwned removes a tree this uid owns even where a job made it unwritable: job code runs as the same uid,
// so it can chmod its own directories read-only, which stops a plain RemoveAll. Owner permissions are restored
// first and the removal tried once more; a tree that still resists makes the boot fail loudly.
func removeAllOwned(path string) error {
	if err := os.RemoveAll(path); err == nil {
		return nil
	}
	restoreOwnerAccess(path)
	return os.RemoveAll(path)
}

// restoreOwnerAccess gives the owner full access to every real directory under path, top down so each one can be
// read before its children are visited. Symlinks are never followed, so nothing outside the tree is touched.
func restoreOwnerAccess(path string) {
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() {
		return
	}
	_ = os.Chmod(path, 0o700)
	entries, _ := os.ReadDir(path)
	for _, entry := range entries {
		restoreOwnerAccess(filepath.Join(path, entry.Name()))
	}
}

func resetWritableTempRemoving(root string, removeAll func(string) error) error {
	entries, err := os.ReadDir(root)
	if err != nil {
		return fmt.Errorf("read writable temp area: %w", err)
	}
	for _, entry := range entries {
		path := filepath.Join(root, entry.Name())
		if err := removeAll(path); err != nil {
			return fmt.Errorf("wipe writable temp entry %q: %w", path, err)
		}
	}
	return nil
}

func writeSource(source []byte) (string, func() error, error) {
	if err := os.MkdirAll(rendererScratchRoot, 0o700); err != nil {
		return "", func() error { return nil }, err
	}
	directory, err := os.MkdirTemp(rendererScratchRoot, "job-")
	if err != nil {
		return "", func() error { return nil }, err
	}
	cleanup := func() error { return cleanupRendererScratch(directory) }
	path := filepath.Join(directory, "source")
	if err := os.WriteFile(path, source, 0o600); err != nil {
		_ = cleanup()
		return "", func() error { return nil }, err
	}
	return path, cleanup, nil
}

func cleanupRendererScratch(directory string) error {
	if err := os.RemoveAll(directory); err != nil {
		return fmt.Errorf("remove renderer job scratch: %w", err)
	}
	if _, err := os.Stat(directory); err == nil {
		return fmt.Errorf("renderer job scratch remains after cleanup")
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("inspect renderer job scratch: %w", err)
	}
	return nil
}
