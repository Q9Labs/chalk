package postgres

import (
	"context"
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/artifactpolicy"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// provisionalEpisode is recoveringEpisode (a class of 6 on sfu-a) created by a Tenant's server:
// its placement waits for its first device join.
func provisionalEpisode(t *testing.T) (context.Context, *pgxpool.Pool, EpisodeRecovery, utilities.ID, utilities.ID, mediaplane.Binding) {
	t.Helper()
	ctx, pool, store, tenantID, episodeID, bound := recoveringEpisode(t)
	if err := sqlc.New(pool).RecordEpisodeFirstJoinPlacement(ctx, sqlc.RecordEpisodeFirstJoinPlacementParams{EpisodeID: uuid(episodeID), TenantID: uuid(tenantID), Booked: 6}); err != nil {
		t.Fatal(err)
	}
	return ctx, pool, store, tenantID, episodeID, bound
}

func firstJoinMark(t *testing.T, ctx context.Context, store EpisodeRecovery, tenantID, episodeID utilities.ID) (int, bool, int64) {
	t.Helper()
	booked, pending, generation, err := store.FirstJoinPlacement(ctx, tenantID, episodeID)
	if err != nil {
		t.Fatal(err)
	}
	return booked, pending, generation
}

// A server-created class first joined from Saudi Arabia moves from its provisional Singapore node to
// Frankfurt in one statement the immutability trigger accepts: the mark is gone, the binding is at
// generation 1 with its booked size, and the provisional node owes a retire.
func TestAFirstJoinMovesAProvisionalPlacementOnce(t *testing.T) {
	ctx, pool, store, tenantID, episodeID, bound := provisionalEpisode(t)
	if booked, pending, generation := firstJoinMark(t, ctx, store, tenantID, episodeID); !pending || booked != 6 || generation != 0 {
		t.Fatalf("mark %d/%t/%d, want a pending class of 6 at generation 0", booked, pending, generation)
	}
	next, err := bound.Moved(mediaplane.Placement{Node: "sfu-fra", Incarnation: "ffff", Reason: mediaplane.PlacementPrimary, Expected: 6})
	if err != nil {
		t.Fatal(err)
	}
	claimed, moved, err := store.SettleFirstJoinPlacement(ctx, tenantID, episodeID, &next)
	if err != nil || !claimed || !moved {
		t.Fatalf("settle claimed %t moved %t: %v", claimed, moved, err)
	}
	stored, err := store.Binding(ctx, tenantID, episodeID)
	if err != nil || stored.Node != "sfu-fra" || stored.Generation != 1 || stored.ExpectedParticipants != 6 {
		t.Fatalf("stored %+v, %v, want sfu-fra at generation 1 sized 6", stored, err)
	}
	var debts int
	if err := pool.QueryRow(ctx, `select count(*) from sfu_retirement_debts where tenant_id = $1 and episode_id = $2 and node = 'sfu-a' and generation = 1`, tenantID.Bytes(), episodeID.Bytes()).Scan(&debts); err != nil || debts != 1 {
		t.Fatalf("%d retirement debts for the provisional node, %v, want 1", debts, err)
	}
	if _, pending, generation := firstJoinMark(t, ctx, store, tenantID, episodeID); pending || generation != 1 {
		t.Fatalf("after the first join pending %t generation %d, want no mark at generation 1", pending, generation)
	}
	again := moveTo(t, bound, "sfu-lon", "llll")
	if claimed, moved, err := store.SettleFirstJoinPlacement(ctx, tenantID, episodeID, &again); err != nil || claimed || moved {
		t.Fatalf("a second first join claimed %t moved %t: %v", claimed, moved, err)
	}
}

// Eight people joining a provisional class first at once, from different countries: one claims and
// moves it, the rest claim nothing and move nothing, so every join follows one placement.
func TestConcurrentFirstJoinsClaimOnePlacement(t *testing.T) {
	ctx, _, store, tenantID, episodeID, bound := provisionalEpisode(t)
	const joins = 8
	var wait sync.WaitGroup
	var mu sync.Mutex
	claims, moves, winner := 0, 0, ""
	for index := range joins {
		wait.Go(func() {
			node := "sfu-" + string(rune('b'+index))
			next := moveTo(t, bound, node, "")
			claimed, moved, err := store.SettleFirstJoinPlacement(ctx, tenantID, episodeID, &next)
			if err != nil {
				t.Errorf("join %d: %v", index, err)
				return
			}
			mu.Lock()
			defer mu.Unlock()
			if claimed {
				claims++
			}
			if moved {
				moves++
				winner = node
			}
		})
	}
	wait.Wait()
	if claims != 1 || moves != 1 {
		t.Fatalf("%d claims and %d moves, want one of each", claims, moves)
	}
	if stored, err := store.Binding(ctx, tenantID, episodeID); err != nil || stored.Node != winner || stored.Generation != 1 {
		t.Fatalf("stored %+v, %v, want the winner %s at generation 1", stored, err, winner)
	}
}

// A first join near the provisional node claims it without a move, and a binding a recovery moved
// first is left where the recovery put it.
func TestAFirstJoinClaimsWithoutMovingWhenItShouldNot(t *testing.T) {
	ctx, _, store, tenantID, episodeID, _ := provisionalEpisode(t)
	if claimed, moved, err := store.SettleFirstJoinPlacement(ctx, tenantID, episodeID, nil); err != nil || !claimed || moved {
		t.Fatalf("a stay claimed %t moved %t: %v", claimed, moved, err)
	}
	if stored, err := store.Binding(ctx, tenantID, episodeID); err != nil || stored.Node != "sfu-a" || stored.Generation != 0 {
		t.Fatalf("stored %+v, %v, want sfu-a untouched", stored, err)
	}

	ctx, _, store, tenantID, episodeID, bound := provisionalEpisode(t)
	if _, err := store.MoveBinding(ctx, tenantID, episodeID, 0, moveTo(t, bound, "sfu-r", "rrrr")); err != nil {
		t.Fatal(err)
	}
	if _, _, generation := firstJoinMark(t, ctx, store, tenantID, episodeID); generation != 1 {
		t.Fatalf("after a recovery the mark reads generation %d, want 1", generation)
	}
	next := moveTo(t, bound, "sfu-fra", "ffff")
	if claimed, moved, err := store.SettleFirstJoinPlacement(ctx, tenantID, episodeID, &next); err != nil || !claimed || moved {
		t.Fatalf("a first join after a recovery claimed %t moved %t: %v", claimed, moved, err)
	}
	if stored, err := store.Binding(ctx, tenantID, episodeID); err != nil || stored.Node != "sfu-r" {
		t.Fatalf("stored %+v, %v, want the recovery's sfu-r", stored, err)
	}
}

// Reading the mark of an Episode that does not exist says so.
func TestFirstJoinPlacementOfAMissingEpisode(t *testing.T) {
	ctx, _, store, tenantID, _, _ := recoveringEpisode(t)
	if _, _, _, err := store.FirstJoinPlacement(ctx, tenantID, accountTenantIntegrationID(t)); !errors.Is(err, episodes.ErrEpisodeNotFound) {
		t.Fatalf("a missing Episode read %v, want ErrEpisodeNotFound", err)
	}
}

// An Episode a Tenant's server creates is placed provisionally, with its booked size kept for its
// first join; one a person's own device creates is placed for good.
func TestOnlyAServerCreatedEpisodeWaitsForItsFirstJoin(t *testing.T) {
	if testing.Short() {
		t.Skip("postgres integration")
	}
	databaseURL := os.Getenv(config.DatabaseURL)
	if databaseURL == "" {
		databaseURL = config.DefaultDatabaseURL
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err := pool.Ping(ctx); err != nil {
		t.Skipf("postgres unavailable: %v", err)
	}
	tenant := accountTenantIntegrationID(t)
	if _, err := pool.Exec(ctx, "insert into tenants(id, name) values ($1, 'First join fixture')", tenant.Bytes()); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := pool.Exec(context.Background(), "delete from tenants where id = $1", tenant.Bytes()); err != nil {
			t.Errorf("remove tenant fixture: %v", err)
		}
	}()
	binding, err := mediaplane.NewBinding(mediaplane.ProviderChalkSFU, mediaplane.BindingSourceDeploymentDefault, "first-join-test")
	if err != nil {
		t.Fatal(err)
	}
	placed, err := binding.Placed(mediaplane.Placement{Node: "sfu-a", Reason: mediaplane.PlacementPrimary, Expected: 4})
	if err != nil {
		t.Fatal(err)
	}
	resolve := func(ctx context.Context, binding mediaplane.Binding) episodeMediaBinding {
		t.Helper()
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(context.Background())
		resolved, err := NewEpisodeLifecycleRepositoryWithMediaBinding(pool, fixedBinding{binding}).
			resolveEpisodeMediaBinding(ctx, sqlc.New(pool).WithTx(tx), tenant, sqlc.Space{}, mediaplane.ClientProviders{}, utilities.ID{})
		if err != nil {
			t.Fatal(err)
		}
		return resolved
	}
	if server := resolve(ctx, placed); server.firstJoin == nil || *server.firstJoin != 0 {
		t.Fatalf("a server-created unbooked Episode kept first join %v, want a mark of 0 booked", server.firstJoin)
	}
	if device := resolve(mediaplane.WithCallerCountry(ctx, "SA"), placed); device.firstJoin != nil {
		t.Fatal("a device-created Episode waits for its first join")
	}
	if device := resolve(mediaplane.WithCallerCountry(ctx, ""), placed); device.firstJoin != nil {
		t.Fatal("a device-created Episode of unknown country waits for its first join")
	}
	if unplaced := resolve(ctx, binding); unplaced.firstJoin != nil {
		t.Fatal("an Episode bound to no node waits for its first join")
	}

	// Creating the Episode writes the mark in the same transaction.
	space := newTestID(t)
	if _, err := pool.Exec(ctx, "insert into spaces(id, name, tenant_id, slug, media_plane) values ($1, 'First join', $2, $3, $4)", space.Bytes(), tenant.Bytes(), "first-join-"+space.String(), string(mediaplane.ProviderChalkSFU)); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := pool.Exec(context.Background(), "delete from spaces where id = $1", space.Bytes()); err != nil {
			t.Errorf("remove space fixture: %v", err)
		}
	}()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	queries := sqlc.New(pool).WithTx(tx)
	artifactPolicy, err := artifactPolicyDocument(artifactpolicy.TenantPolicy{
		TranscriptionCeiling: artifactpolicy.TranscriptionAutomatic, TranscriptionDefault: artifactpolicy.TranscriptionDisabled,
		ProviderPolicyVersion: "provider.v1", RecordingRetention: 24 * time.Hour, TranscriptRetention: 12 * time.Hour, TranscriptionSourceWindow: time.Hour,
	}, artifactpolicy.SpacePolicy{Recording: artifactpolicy.RecordingDisabled, Transcription: artifactpolicy.TranscriptionDisabled})
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Hour)
	episode := newTestID(t)
	if _, err := createBoundEpisode(ctx, queries, sqlc.CreateLifecycleEpisodeParams{
		ID: uuid(episode), TenantID: uuid(tenant), SpaceID: uuid(space), DeadlineAt: timestamptz(&deadline), ArtifactPolicy: artifactPolicy,
	}, resolve(ctx, placed)); err != nil {
		t.Fatal(err)
	}
	var marked int
	if err := tx.QueryRow(ctx, "select count(*) from episode_first_join_placements where episode_id = $1 and tenant_id = $2", episode.Bytes(), tenant.Bytes()).Scan(&marked); err != nil || marked != 1 {
		t.Fatalf("%d marks for the created Episode, %v, want 1", marked, err)
	}
}
