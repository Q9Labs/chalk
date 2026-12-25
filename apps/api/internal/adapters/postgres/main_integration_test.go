package postgres_test

import (
	"os"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/obs"
)

// TestMain configures the event kernel, which the API does at start. Any test can then run first, or alone in its own process.
func TestMain(m *testing.M) {
	obs.Configure(obs.Config{Module: "api", Env: "test", SourceID: "src-test"})
	os.Exit(m.Run())
}
