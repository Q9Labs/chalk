package postgres

import (
	"context"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

func TestRenderTransactionTriesAClashAtMostThreeTimes(t *testing.T) {
	repository := NewRecordingRenderRepositoryWithPool(handoverTestPool(t), true)
	for name, test := range map[string]struct {
		code           string
		failures, runs int
	}{
		"serialization failure once":   {code: "40001", failures: 1, runs: 2},
		"deadlock once":                {code: "40P01", failures: 1, runs: 2},
		"serialization failure always": {code: "40001", failures: 9, runs: 3},
		"any other error":              {code: "23505", failures: 9, runs: 1},
	} {
		t.Run(name, func(t *testing.T) {
			runs := 0
			err := repository.transaction(t.Context(), pgx.TxOptions{IsoLevel: pgx.Serializable}, func(tx pgx.Tx, _ sqlc.Querier) error {
				runs++
				if runs > test.failures {
					return nil
				}
				_, err := tx.Exec(context.Background(), `do $$ begin raise exception using errcode = '`+test.code+`'; end $$`)
				return err
			})
			if runs != test.runs || (err == nil) != (test.failures < test.runs) {
				t.Fatalf("runs=%d want=%d err=%v", runs, test.runs, err)
			}
		})
	}
}
