package postgres_test

import (
	"fmt"
	"os"
	"testing"
)

// TestMain drops the database the tests copied, once the last test has ended.
func TestMain(m *testing.M) {
	code := m.Run()
	if template.drop != nil {
		if err := template.drop(); err != nil {
			fmt.Fprintln(os.Stderr, "drop the template database:", err)
			code = max(code, 1)
		}
	}
	os.Exit(code)
}
