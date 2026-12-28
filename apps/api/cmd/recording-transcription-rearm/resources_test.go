package main

import "testing"

// The API's address leads to PgBouncer, which does not keep session settings, so a dry run there would not be read-only.
func TestTheDryRunOpensReadOnlySessionsPastThePooler(t *testing.T) {
	for name, scenario := range map[string]struct {
		apply    bool
		readOnly string
	}{"dry run": {readOnly: "on"}, "apply": {apply: true}} {
		t.Run(name, func(t *testing.T) {
			pool, err := openRearmDatabase(t.Context(), scenario.apply, "postgres://operator:secret@db.example:6432/chalk?sslmode=disable")
			if err != nil {
				t.Fatal(err)
			}
			defer pool.Close()
			connection := pool.Config().ConnConfig
			if connection.Port != 5432 || connection.RuntimeParams["default_transaction_read_only"] != scenario.readOnly {
				t.Fatalf("port %d, read-only %q", connection.Port, connection.RuntimeParams["default_transaction_read_only"])
			}
		})
	}
}
