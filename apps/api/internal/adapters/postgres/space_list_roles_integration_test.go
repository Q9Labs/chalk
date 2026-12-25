package postgres

import (
	"context"
	"fmt"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// statementCounter counts the statements a pool sends to Postgres.
type statementCounter struct{ sent atomic.Int64 }

func (c *statementCounter) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	c.sent.Add(1)
	return ctx
}

func (*statementCounter) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// A longer page of Spaces costs no more statements, because each one is a round trip to the database.
func TestListSpacesSendsTheSameStatementsForAnyPageSize(t *testing.T) {
	pool := settingsPool(t)
	tenant := seedSpacesWithRoles(t, pool, 12)
	config := pool.Config()
	counter := &statementCounter{}
	config.ConnConfig.Tracer = counter
	counted, err := pgxpool.NewWithConfig(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(counted.Close)
	repository := NewSpaceRepository(sqlc.New(counted), counted)

	for _, order := range []spaces.ListOrder{spaces.ListOrderCreated, spaces.ListOrderActive} {
		statements := func(size int) int64 {
			before := counter.sent.Load()
			if got := len(listSpacesPage(t, repository, tenant, size, order)); got != size {
				t.Fatalf("a page of %d by %q has %d Spaces", size, order, got)
			}
			return counter.sent.Load() - before
		}
		if short, long := statements(2), statements(12); short != long {
			t.Errorf("by %q, a page of 2 Spaces sent %d statements and a page of 12 sent %d, want the same", order, short, long)
		}
	}
}

// A listed Space carries the same roles, in the same order, as the Space read on its own.
func TestListedSpacesCarryTheRolesOfASingleRead(t *testing.T) {
	pool := settingsPool(t)
	tenant := seedSpacesWithRoles(t, pool, 5)
	repository := NewSpaceRepository(sqlc.New(pool), pool)

	for _, order := range []spaces.ListOrder{spaces.ListOrderCreated, spaces.ListOrderActive} {
		empty := 0
		for _, listed := range listSpacesPage(t, repository, tenant, 5, order) {
			single, err := repository.GetSpace(t.Context(), tenant, listed.ID)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(listed.Roles, single.Roles) {
				t.Errorf("by %q, %s lists roles %+v, want %+v as read on its own", order, listed.Name, listed.Roles, single.Roles)
			}
			if len(listed.Roles) == 0 {
				empty++
			}
		}
		if empty != 1 {
			t.Errorf("by %q, %d Spaces have no roles, want only the one seeded without any", order, empty)
		}
	}
}

// A Tenant never sees another Tenant's roles, even when the query is handed the other Tenant's Space IDs.
func TestListedSpacesNeverCarryAnotherTenantsRoles(t *testing.T) {
	pool := settingsPool(t)
	mine, other := seedSpacesWithRoles(t, pool, 4), seedSpacesWithRoles(t, pool, 4)
	queries := sqlc.New(pool)
	repository := NewSpaceRepository(queries, pool)

	var spaceIDs []pgtype.UUID
	wanted := 0
	for _, space := range listSpacesPage(t, repository, mine, 4, spaces.ListOrderCreated) {
		spaceIDs = append(spaceIDs, uuid(space.ID))
		wanted += len(space.Roles)
		for _, role := range space.Roles {
			if role.TenantID != mine || role.SpaceID != space.ID {
				t.Errorf("%s lists role %+v, which belongs elsewhere", space.Name, role)
			}
		}
	}
	for _, space := range listSpacesPage(t, repository, other, 4, spaces.ListOrderCreated) {
		spaceIDs = append(spaceIDs, uuid(space.ID))
	}

	roles, err := queries.ListRolesForSpaces(t.Context(), sqlc.ListRolesForSpacesParams{TenantID: uuid(mine), SpaceIds: spaceIDs})
	if err != nil {
		t.Fatal(err)
	}
	if len(roles) != wanted || wanted == 0 {
		t.Errorf("both Tenants' Space IDs gave %d roles, want this Tenant's own %d", len(roles), wanted)
	}
	for _, role := range roles {
		if role.TenantID != uuid(mine) {
			t.Errorf("read role %+v of another Tenant", role)
		}
	}
}

// seedSpacesWithRoles gives a new Tenant count Spaces. The first has no roles, the second one, and so on. Roles
// are inserted newest first and in pairs made at the same time, so neither the order they are stored in nor the
// time alone gives the right order.
func seedSpacesWithRoles(t *testing.T, pool *pgxpool.Pool, count int) utilities.ID {
	t.Helper()
	own := mediaplane.ProviderChalkSFU.SettingName()
	tenant, first := seedSettingsSpace(t, pool, nil, &own, own)
	made := time.Now().UTC().Truncate(time.Microsecond)
	for i := range count {
		space := first
		if i > 0 {
			space = accountTenantIntegrationID(t)
			mustExec(t, pool, `insert into spaces (id,tenant_id,name,slug,media_plane) values ($1,$2,$3,$4,$5)`,
				space.Bytes(), tenant.Bytes(), fmt.Sprintf("Space with %d roles", i), fmt.Sprintf("roles-%d", i), own)
		}
		for role := range i {
			mustExec(t, pool, `insert into space_roles (id,tenant_id,space_id,name,capabilities,created_at) values ($1,$2,$3,$4,array['subscribe'],$5)`,
				accountTenantIntegrationID(t).Bytes(), tenant.Bytes(), space.Bytes(), fmt.Sprintf("role-%d", role), made.Add(-time.Duration(role/2)*time.Minute))
		}
	}
	return tenant
}

func listSpacesPage(t *testing.T, repository SpaceRepository, tenant utilities.ID, size int, order spaces.ListOrder) []spaces.Space {
	t.Helper()
	page, err := pagination.NewPageRequest(size, nil)
	if err != nil {
		t.Fatal(err)
	}
	list, err := repository.ListSpacesFiltered(t.Context(), tenant, page, spaces.ListOptions{Order: order})
	if err != nil {
		t.Fatal(err)
	}
	return list.Spaces
}
