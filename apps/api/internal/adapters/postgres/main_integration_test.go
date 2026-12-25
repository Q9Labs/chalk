package postgres_test

import (
	"fmt"
	"os"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/obs"
)

// TestMain configures the event kernel, which the API does at start, so any test can run first or alone. Once the last
// test has ended it drops the database the tests copied.
func TestMain(m *testing.M) {
	obs.Configure(obs.Config{Module: "api", Env: "test", SourceID: "src-test"})
	code := m.Run()
	if template.drop != nil {
		if err := template.drop(); err != nil {
			fmt.Fprintln(os.Stderr, "drop the template database:", err)
			code = max(code, 1)
		}
	}
	os.Exit(code)
}
