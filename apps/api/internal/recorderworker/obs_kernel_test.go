package recorderworker

import (
	"os"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/obs"
)

func TestMain(m *testing.M) {
	obs.Configure(obs.Config{Module: "recorder_capture", Env: "test", SourceID: "src-test"})
	os.Exit(m.Run())
}
