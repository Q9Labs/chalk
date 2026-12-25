package postgres_test

import (
	"context"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/q9labs/chalk/apps/api/db/migrations"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// template is a migrated, empty database that tests copy. Running every migration takes seconds; a copy takes
// milliseconds and holds the same schema and rows.
var template struct {
	once sync.Once
	name string
	drop func() error
	err  error
}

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

// migratedTemplate returns the quoted name of the template, which the first caller creates.
func migratedTemplate(t *testing.T, admin *pgxpool.Pool) string {
	t.Helper()
	template.once.Do(func() { template.err = createTemplate(t.Context(), admin.Config()) })
	if template.err != nil {
		t.Fatalf("create the template database: %v", template.err)
	}
	return template.name
}

func createTemplate(ctx context.Context, admin *pgxpool.Config) error {
	id, err := utilities.NewID()
	if err != nil {
		return err
	}
	name := pgx.Identifier{"chalk_template_" + strings.ReplaceAll(id.String(), "-", "")}
	template.name = name.Sanitize()
	server := admin.ConnConfig.Copy()
	execute := func(ctx context.Context, statement string) error {
		connection, err := pgx.ConnectConfig(ctx, server)
		if err != nil {
			return err
		}
		defer connection.Close(ctx)
		_, err = connection.Exec(ctx, statement)
		return err
	}
	if err := execute(ctx, "create database "+template.name); err != nil {
		return err
	}
	template.drop = func() error {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return execute(ctx, "drop database "+template.name+" with (force)")
	}
	target := server.Copy()
	target.Database = name[0]
	// PostgreSQL refuses to copy a database somebody is connected to, so the migration's connection closes first.
	database := stdlib.OpenDB(*target)
	defer database.Close()
	provider, err := goose.NewProvider(goose.DialectPostgres, database, migrations.Files, goose.WithLogger(goose.NopLogger()))
	if err != nil {
		return err
	}
	_, err = provider.Up(ctx)
	return err
}
