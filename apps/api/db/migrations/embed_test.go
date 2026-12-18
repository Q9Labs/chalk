package migrations

import (
	"testing"
	"testing/fstest"

	"github.com/pressly/goose/v3"
)

// Goose reads the version of each file on its own, so this fails when the API's readiness check and the migrator
// disagree about the newest migration.
func TestLatestVersionMatchesGoose(t *testing.T) {
	entries, err := Files.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	var newest int64
	for _, entry := range entries {
		version, err := goose.NumericComponent(entry.Name())
		if err != nil {
			t.Fatal(err)
		}
		newest = max(newest, version)
	}
	if LatestVersion != newest {
		t.Fatalf("LatestVersion = %d, newest migration = %d", LatestVersion, newest)
	}
}

func TestLatestVersionRefusesABrokenMigrationSet(t *testing.T) {
	for name, files := range map[string]fstest.MapFS{
		"no migrations":     {},
		"no version prefix": {"20260101000000_ok.sql": {}, "add_table.sql": {}},
		"no separator":      {"20260101000000.sql": {}},
	} {
		if version, err := latestVersion(files); err == nil {
			t.Errorf("%s: version = %d, want an error", name, version)
		}
	}
}
