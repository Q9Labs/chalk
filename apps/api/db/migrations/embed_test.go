package migrations

import (
	"strconv"
	"strings"
	"testing"
)

func TestLatestVersionMatchesNewestMigration(t *testing.T) {
	entries, err := Files.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	var newest int64
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".sql") {
			continue
		}
		versionText, _, ok := strings.Cut(name, "_")
		if !ok {
			t.Fatalf("migration file %q has no version separator", name)
		}
		version, err := strconv.ParseInt(versionText, 10, 64)
		if err != nil {
			t.Fatalf("parse migration file %q version: %v", name, err)
		}
		if version > newest {
			newest = version
		}
	}
	if LatestVersion != newest {
		t.Fatalf("LatestVersion = %d, newest migration = %d", LatestVersion, newest)
	}
}
