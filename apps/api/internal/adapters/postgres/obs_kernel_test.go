package postgres

import (
	"os"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/obs"
)

func TestMain(m *testing.M) {
	obs.Configure(obs.Config{Module: "api", Env: "test", SourceID: "src-test"})
	os.Exit(m.Run())
}
