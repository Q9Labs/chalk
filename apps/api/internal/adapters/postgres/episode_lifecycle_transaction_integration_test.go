package postgres

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

type sessionSettings struct{ commit, lock, statement, transaction string }

var (
	sessionDefaults   = sessionSettings{"off", "11s", "12s", "13s"}
	lifecycleSettings = sessionSettings{"on", "750ms", "2s", "3s"}
)

func readSettings(t *testing.T, db sqlc.DBTX) sessionSettings {
	t.Helper()
	var s sessionSettings
	if err := db.QueryRow(t.Context(), `select current_setting('synchronous_commit'), current_setting('lock_timeout'),
		current_setting('statement_timeout'), current_setting('transaction_timeout')`).Scan(&s.commit, &s.lock, &s.statement, &s.transaction); err != nil {
		t.Fatal(err)
	}
	return s
}

// singleConnection gives every transaction the same connection, whose own settings all differ from the lifecycle ones.
func singleConnection(config *pgxpool.Config) {
	config.MaxConns = 1
	config.ConnConfig.RuntimeParams["synchronous_commit"] = sessionDefaults.commit
	config.ConnConfig.RuntimeParams["lock_timeout"] = sessionDefaults.lock
	config.ConnConfig.RuntimeParams["statement_timeout"] = sessionDefaults.statement
	config.ConnConfig.RuntimeParams["transaction_timeout"] = sessionDefaults.transaction
}

func backendPID(t *testing.T, pool *pgxpool.Pool) (pid int) {
	t.Helper()
	if err := pool.QueryRow(t.Context(), `select pg_backend_pid()`).Scan(&pid); err != nil {
		t.Fatal(err)
	}
	return pid
}

func TestLifecycleTransactionSettingsApplyAndDoNotLeak(t *testing.T) {
	pool, trips := countedPool(t, singleConnection)
	repository := NewEpisodeLifecycleRepository(pool)
	pid := backendPID(t, pool)
	readSettings(t, pool)
	for name, outcome := range map[string]error{"commit": nil, "rollback": errors.New("work failed")} {
		var inside sessionSettings
		var err error
		made := trips.during(func() {
			err = repository.transaction(t.Context(), func(_ *sqlc.Queries, tx pgx.Tx) error {
				inside = readSettings(t, tx)
				return outcome
			})
		})
		if !errors.Is(err, outcome) {
			t.Fatalf("%s: got %v, want %v", name, err, outcome)
		}
		if inside != lifecycleSettings {
			t.Errorf("%s: settings inside the transaction are %+v", name, inside)
		}
		if after := readSettings(t, pool); after != sessionDefaults {
			t.Errorf("%s: settings left on the connection are %+v", name, after)
		}
		if made != 3 {
			t.Errorf("%s: the setup, one statement and the end took %d round trips, want 3", name, made)
		}
	}
	if backendPID(t, pool) != pid {
		t.Error("the transactions did not share one connection")
	}
}

func TestLifecycleTransactionNeverBeginsWithoutItsSettings(t *testing.T) {
	pool, _ := countedPool(t, singleConnection)
	for _, value := range []string{"= on", "= '750ms'", "= '2s'", "= '3s'"} {
		broken := strings.Replace(beginLifecycle, value, "= 'nonsense'", 1)
		if broken == beginLifecycle {
			t.Fatalf("the setup has no value %s", value)
		}
		if tx, err := pool.BeginTx(t.Context(), pgx.TxOptions{BeginQuery: broken}); err == nil {
			_ = tx.Rollback(t.Context())
			t.Fatalf("a transaction began although setting %s failed", value)
		}
		if after := readSettings(t, pool); after != sessionDefaults {
			t.Errorf("after setting %s failed, the pool hands out %+v", value, after)
		}
	}
}

// slowSetup runs the real setup and then sleeps in it, so a cancellation arrives before the setup ends.
type slowSetup struct{ *pgxpool.Pool }

func (s slowSetup) BeginTx(ctx context.Context, options pgx.TxOptions) (pgx.Tx, error) {
	options.BeginQuery += "; select pg_sleep(10)"
	return s.Pool.BeginTx(ctx, options)
}

func TestLifecycleTransactionCancelledDuringSetup(t *testing.T) {
	pool, _ := countedPool(t, singleConnection)
	watcher, _ := countedPool(t, nil)
	pid := backendPID(t, pool)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- NewEpisodeLifecycleRepository(slowSetup{pool}).transaction(ctx, func(*sqlc.Queries, pgx.Tx) error {
			return errors.New("work ran")
		})
	}()
	for sleeping := false; !sleeping; {
		if err := watcher.QueryRow(t.Context(), `select exists(select from pg_stat_activity where pid = $1 and wait_event = 'PgSleep')`, pid).Scan(&sleeping); err != nil {
			t.Fatal(err)
		}
	}
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v, want the cancellation", err)
	}
	if after := readSettings(t, pool); after != sessionDefaults {
		t.Errorf("the next user of the pool sees %+v", after)
	}
	if err := NewEpisodeLifecycleRepository(pool).transaction(t.Context(), func(_ *sqlc.Queries, tx pgx.Tx) error {
		if inside := readSettings(t, tx); inside != lifecycleSettings {
			t.Errorf("the next lifecycle transaction has %+v", inside)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
