package postgres

import (
	"fmt"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func fenceSnapshot(generation int, selectedBy string) string {
	by := ""
	if selectedBy != "" {
		by = fmt.Sprintf(`, "selected_by": %q`, selectedBy)
	}
	return fmt.Sprintf(`{"media_plane_binding": {"provider": "chalk_sfu", "node": "sfu-%d", "generation": %d%s}}`, generation, generation, by)
}

// The release before this one moves a live Episode by rewriting its binding through a struct that
// does not know selected_by, so a rollback must not strand an Episode born on this release. The
// fence accepts the move that drops selected_by and nothing else about it.
func TestBindingMoveMayDropSelectedByButNotChangeIt(t *testing.T) {
	pool := settingsPool(t)
	tenant, space := seedSettingsSpace(t, pool, nil, nil, "chalk_sfu")
	episode, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	mustExec(t, pool, `insert into episodes(id, status, space_id, tenant_id, config_snapshot) values ($1, 'active', $2, $3, $4::jsonb)`, episode.Bytes(), space.Bytes(), tenant.Bytes(), fenceSnapshot(0, "space"))
	move := func(snapshot string) error {
		_, err := pool.Exec(t.Context(), `update episodes set config_snapshot = $2::jsonb where id = $1`, episode.Bytes(), snapshot)
		return err
	}

	if err := move(fenceSnapshot(1, "space")); err != nil {
		t.Fatalf("a move that keeps selected_by: %v", err)
	}
	if err := move(fenceSnapshot(2, "tenant")); err == nil || !strings.Contains(err.Error(), "immutable") {
		t.Fatalf("a move that changes selected_by: got %v, want it refused", err)
	}
	if err := move(fenceSnapshot(2, "")); err != nil {
		t.Fatalf("the previous release's move, which drops selected_by: %v", err)
	}
	if err := move(fenceSnapshot(3, "space")); err == nil || !strings.Contains(err.Error(), "immutable") {
		t.Fatalf("a move that adds selected_by: got %v, want it refused", err)
	}
}

// The release before this one does not know expected_participants either, so its move of an Episode
// born on this release drops it. The fence accepts that drop, and refuses a changed or added size.
func TestBindingMoveMayDropExpectedParticipantsButNotChangeIt(t *testing.T) {
	pool := settingsPool(t)
	tenant, space := seedSettingsSpace(t, pool, nil, nil, "chalk_sfu")
	episode, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	sized := func(generation, expected int) string {
		size := ""
		if expected > 0 {
			size = fmt.Sprintf(`, "expected_participants": %d`, expected)
		}
		return fmt.Sprintf(`{"media_plane_binding": {"provider": "chalk_sfu", "node": "sfu-%d", "generation": %d, "selected_by": "space"%s}}`, generation, generation, size)
	}
	mustExec(t, pool, `insert into episodes(id, status, space_id, tenant_id, config_snapshot) values ($1, 'active', $2, $3, $4::jsonb)`, episode.Bytes(), space.Bytes(), tenant.Bytes(), sized(0, 6))
	move := func(snapshot string) error {
		_, err := pool.Exec(t.Context(), `update episodes set config_snapshot = $2::jsonb where id = $1`, episode.Bytes(), snapshot)
		return err
	}
	if err := move(sized(1, 6)); err != nil {
		t.Fatalf("a move that keeps the size: %v", err)
	}
	if err := move(sized(2, 8)); err == nil || !strings.Contains(err.Error(), "immutable") {
		t.Fatalf("a move that changes the size: got %v, want it refused", err)
	}
	if err := move(sized(2, 0)); err != nil {
		t.Fatalf("the previous release's move, which drops the size: %v", err)
	}
	if err := move(sized(3, 6)); err == nil || !strings.Contains(err.Error(), "immutable") {
		t.Fatalf("a move that adds a size: got %v, want it refused", err)
	}
}
