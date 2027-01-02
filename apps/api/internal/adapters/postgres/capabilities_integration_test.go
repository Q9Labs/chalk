package postgres

import (
	"encoding/json"
	"regexp"
	"slices"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/capabilities"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// The database check keeps its own copy of the capability names. A name in only
// one of the two lists makes a role the API accepts fail to save, or the reverse.
func TestDatabaseCapabilityCheckMatchesTheContract(t *testing.T) {
	pool := settingsPool(t)
	var source string
	if err := pool.QueryRow(t.Context(), `select prosrc from pg_proc where oid = 'valid_capabilities(text[])'::regprocedure`).Scan(&source); err != nil {
		t.Fatal(err)
	}
	var stored []string
	for _, match := range regexp.MustCompile(`'([A-Za-z.]+)'`).FindAllStringSubmatch(source, -1) {
		stored = append(stored, match[1])
	}
	want := capabilities.All()
	slices.Sort(stored)
	slices.Sort(want)
	if !slices.Equal(stored, want) {
		t.Fatalf("valid_capabilities allows %v, the contract has %v", stored, want)
	}

	var valid bool
	if err := pool.QueryRow(t.Context(), `select valid_capabilities($1)`, want).Scan(&valid); err != nil || !valid {
		t.Fatalf("the database refused every contract capability together: valid=%v err=%v", valid, err)
	}
}

func TestNewSpaceStartsWithTheContractRoles(t *testing.T) {
	pool := settingsPool(t)
	own := mediaplane.ProviderChalkSFU.SettingName()
	tenant, _ := seedSettingsSpace(t, pool, nil, &own, own)
	mustExec(t, pool, `insert into tenant_artifact_policies (tenant_id) values ($1)`, tenant.Bytes())
	t.Cleanup(func() { mustExec(t, pool, `delete from space_create_requests where tenant_id=$1`, tenant.Bytes()) })
	request, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	created, err := spaces.NewService(NewSpaceRepository(sqlc.New(pool), pool)).CreateSpace(t.Context(), spaces.CreateSpaceInput{
		TenantID: tenant, Name: "Default roles", Slug: "default-roles-" + request.String(),
		MediaPlane: own, AdmissionPolicy: json.RawMessage(`{"mode":"open"}`),
		DefaultEpisodeDurationSeconds: 3600, MaximumEpisodeDurationSeconds: 86400, LingerWindowSeconds: 60,
		RequestKey: request.String(),
	})
	if err != nil {
		t.Fatal(err)
	}
	want := capabilities.DefaultRoles()
	if len(created.Roles) != len(want) {
		t.Fatalf("a new Space has %d roles, want %d", len(created.Roles), len(want))
	}
	for _, role := range want {
		if !slices.ContainsFunc(created.Roles, func(stored spaces.Role) bool {
			return stored.Name == role.Name && slices.Equal(stored.Capabilities, role.Capabilities)
		}) {
			t.Errorf("the %s role is missing or differs: %+v", role.Name, created.Roles)
		}
	}
}
