package migrations

import (
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"strconv"
	"strings"
)

// Files is the immutable migration set shipped in the API and migrator images.
//
//go:embed *.sql
var Files embed.FS

// LatestVersion is the version of the newest embedded migration.
var LatestVersion = mustLatestVersion(Files)

func mustLatestVersion(files fs.FS) int64 {
	version, err := latestVersion(files)
	if err != nil {
		panic(err)
	}
	return version
}

func latestVersion(files fs.FS) (int64, error) {
	names, err := fs.Glob(files, "*.sql")
	if err != nil {
		return 0, err
	}
	if len(names) == 0 {
		return 0, errors.New("no migrations are embedded")
	}
	var latest int64
	for _, name := range names {
		prefix, _, found := strings.Cut(name, "_")
		version, err := strconv.ParseInt(prefix, 10, 64)
		if !found || err != nil || version < 1 {
			return 0, fmt.Errorf("migration %q has no numeric version prefix", name)
		}
		latest = max(latest, version)
	}
	return latest, nil
}
