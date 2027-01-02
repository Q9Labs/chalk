package postgres_test

import (
	"slices"
	"testing"

	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/q9labs/chalk/apps/api/db/migrations"
)

// Every key that could export with recordings:read still can, and no other key gains a permission.
func TestRecordingExportScopeMigrationKeepsExistingKeysExporting(t *testing.T) {
	pool := stoppedCompletionPool(t)
	db := stdlib.OpenDB(*pool.Config().ConnConfig)
	defer db.Close()
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.Files, goose.WithLogger(goose.NopLogger()))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(t.Context(), 20270102120000); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(t.Context(), `
with tenant as (insert into tenants (id, name) values (gen_random_uuid(), 'Export') returning id)
insert into api_keys (id, name, scopes, tenant_id, key_hash, key_prefix, expires_at)
select gen_random_uuid(), name, scopes, tenant.id, 'hash', name, now() + interval '1 day'
from tenant, (values
    ('reader', array['recordings:read', 'spaces:read']),
    ('writer', array['recordings:read', 'recordings:write']),
    ('unrelated', array['spaces:read'])
) as key (name, scopes)`); err != nil {
		t.Fatal(err)
	}
	// The second pass is a rollback followed by a new deploy.
	for range 2 {
		if _, err := provider.Up(t.Context()); err != nil {
			t.Fatal(err)
		}
		for name, want := range map[string][]string{
			"reader":    {"recordings:read", "spaces:read", "recordings:write"},
			"writer":    {"recordings:read", "recordings:write"},
			"unrelated": {"spaces:read"},
		} {
			var got []string
			if err := pool.QueryRow(t.Context(), `select scopes from api_keys where name = $1`, name).Scan(&got); err != nil || !slices.Equal(got, want) {
				t.Fatalf("%s key has %v, want %v (error %v)", name, got, want, err)
			}
		}
		if _, err := provider.DownTo(t.Context(), 20270102120000); err != nil {
			t.Fatal(err)
		}
	}
}
