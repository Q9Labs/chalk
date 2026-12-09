package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/publicinvites"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
)

func capacityWaitPool(t *testing.T) (context.Context, *pgxpool.Pool) {
	t.Helper()
	if testing.Short() {
		t.Skip("postgres integration")
	}
	databaseURL := os.Getenv(config.DatabaseURL)
	if databaseURL == "" {
		databaseURL = config.DefaultDatabaseURL
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	t.Cleanup(cancel)
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := pool.Ping(ctx); err != nil {
		t.Skipf("postgres unavailable: %v", err)
	}
	return ctx, pool
}

// The API reads the controller's last word on growth: nothing until the controller reports, what it
// said while that is fresh, nothing once it goes quiet, and when the newest booting node started.
func TestTheAPIReadsWhetherTheWindowControllerIsAddingRoom(t *testing.T) {
	ctx, pool := capacityWaitPool(t)
	application := "capacity-wait-" + newTestID(t).String()
	node := mediaplane.WindowNodePrefix + newTestID(t).String()
	t.Cleanup(func() {
		for _, sql := range []string{"delete from sfu_window_controller_state where application_id = $1", "delete from sfu_window_nodes where application_id = $1"} {
			if _, err := pool.Exec(context.Background(), sql, application); err != nil {
				t.Errorf("remove fixture: %v", err)
			}
		}
	})
	queries := sqlc.New(pool)
	read := func(now time.Time) sfufleet.Growth {
		t.Helper()
		growth, err := ReadSFUWindowGrowth(ctx, queries, application, now)
		if err != nil {
			t.Fatal(err)
		}
		return growth
	}
	now := time.Now()
	if got := read(now); got.CanGrow || !got.NewestStart.IsZero() {
		t.Fatalf("before the controller reports the API read %+v, want nothing", got)
	}
	store := SFUWindowStore{queries: queries}
	if err := store.RecordGrowth(ctx, application, now, true); err != nil {
		t.Fatal(err)
	}
	started := now.Add(-20 * time.Second).Truncate(time.Microsecond)
	if _, err := pool.Exec(ctx, `insert into sfu_window_nodes(id, application_id, provider_firewall_id, created_at)
		values ($1, $2, gen_random_uuid(), $3)`, node, application, started); err != nil {
		t.Fatal(err)
	}
	if got := read(now); !got.CanGrow || !got.NewestStart.Equal(started) {
		t.Fatalf("with a node booting the API read %+v, want growth from %s", got, started)
	}
	if got := read(now.Add(sfufleet.GrowthFreshness + time.Second)); got.CanGrow {
		t.Fatal("a controller quiet for longer than GrowthFreshness still said room is coming")
	}
	if err := store.RecordGrowth(ctx, application, now, false); err != nil {
		t.Fatal(err)
	}
	if got := read(now); got.CanGrow {
		t.Fatal("the controller's latest pass said it cannot grow, but the API read growth")
	}
}

// Every Participant of one Space who joins while room starts is told to wait, and the Space becomes
// one pending demand, however many of them ask at once. Once they all stop asking, the demand lapses
// after two minutes so the controller never boots room for a call nobody is waiting on.
func TestManyParticipantsWaitingForOneSpaceAreOnePendingDemandUntilTheyStopAsking(t *testing.T) {
	ctx, pool := capacityWaitPool(t)
	tenant, space := accountTenantIntegrationID(t), newTestID(t)
	t.Cleanup(func() {
		for _, sql := range []string{"delete from sfu_pending_demand where tenant_id = $1", "delete from spaces where tenant_id = $1", "delete from tenants where id = $1"} {
			if _, err := pool.Exec(context.Background(), sql, tenant.Bytes()); err != nil {
				t.Errorf("remove fixture: %v", err)
			}
		}
	})
	if _, err := pool.Exec(ctx, "insert into tenants(id, name) values ($1, 'Capacity wait fixture')", tenant.Bytes()); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "insert into spaces(id, name, tenant_id, slug, media_plane) values ($1, 'Capacity wait', $2, $3, $4)",
		space.Bytes(), tenant.Bytes(), "capacity-wait-"+space.String(), string(mediaplane.ProviderChalkSFU)); err != nil {
		t.Fatal(err)
	}
	repo := NewEpisodeLifecycleRepositoryWithMediaBinding(pool, fixedBinding{})
	wait := mediaplane.Placement{Reason: mediaplane.PlacementCapacityWait, Wait: 15 * time.Second}.Refusal()
	var joins sync.WaitGroup
	failures := make(chan error, 8)
	for range 8 {
		joins.Go(func() {
			if err := repo.withRefusedSFUDemand(ctx, tenant, space, wait); !errors.Is(err, mediaplane.ErrCapacityWait) {
				failures <- err
			}
		})
	}
	joins.Wait()
	close(failures)
	for err := range failures {
		t.Fatalf("a waiting Participant got %v, want the capacity wait", err)
	}
	var rows int
	if err := pool.QueryRow(ctx, "select count(*) from sfu_pending_demand where tenant_id = $1 and space_id = $2", tenant.Bytes(), space.Bytes()).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 1 {
		t.Fatalf("eight waiting Participants left %d pending rows for their Space, want one", rows)
	}
	waiting := func(at time.Time) bool {
		t.Helper()
		pending, err := sqlc.New(pool).ListSFUPendingDemand(ctx, timestamptzValue(at))
		if err != nil {
			t.Fatal(err)
		}
		for _, row := range pending {
			if row.SpaceID.Bytes == space.Bytes() {
				return true
			}
		}
		return false
	}
	if !waiting(time.Now().Add(110 * time.Second)) {
		t.Fatal("the Space stopped waiting for room before its Participants had been quiet for two minutes")
	}
	if waiting(time.Now().Add(130 * time.Second)) {
		t.Fatal("the Space still waits for room after its Participants stopped asking two minutes ago")
	}
}

// waitingBinding answers every placement with a capacity wait, as a full fleet does while room starts.
type waitingBinding struct{}

func (waitingBinding) ResolveBinding(context.Context, tenants.Tenant, spaces.Space, mediaplane.ClientProviders, mediaplane.PlacementRequest) (*mediaplane.Binding, error) {
	return nil, mediaplane.Placement{Reason: mediaplane.PlacementCapacityWait, Wait: 15 * time.Second}.Refusal()
}

// A guest who knocks on an approval-only Space while room starts is told to wait, and the Space's demand
// is recorded like a direct join's, so the window controller opens room for the guest's retry.
func TestAGuestKnockingWhileRoomStartsIsToldToWaitAndRecordsDemand(t *testing.T) {
	ctx, pool := capacityWaitPool(t)
	tenant, account := accountTenantIntegrationID(t), accountTenantIntegrationID(t)
	t.Cleanup(func() {
		for _, sql := range []string{"delete from sfu_pending_demand where tenant_id = $1", "delete from space_public_arrivals where tenant_id = $1",
			"delete from space_public_invites where tenant_id = $1", "delete from space_create_requests where tenant_id = $1", "delete from spaces where tenant_id = $1",
			"delete from tenant_artifact_policies where tenant_id = $1", "delete from tenants where id = $1"} {
			if _, err := pool.Exec(context.Background(), sql, tenant.Bytes()); err != nil {
				t.Errorf("remove fixture: %v", err)
			}
		}
		if _, err := pool.Exec(context.Background(), "delete from users where id = $1", account.Bytes()); err != nil {
			t.Errorf("remove user fixture: %v", err)
		}
	})
	for _, fixture := range []struct {
		sql  string
		args []any
	}{
		{"insert into users(id, name, email) values ($1, 'Space host', $2)", []any{account.Bytes(), account.String() + "@capacity-wait.test"}},
		{"insert into tenants(id, name) values ($1, 'Capacity wait knock fixture')", []any{tenant.Bytes()}},
		{"insert into tenant_artifact_policies(tenant_id) values ($1)", []any{tenant.Bytes()}},
	} {
		if _, err := pool.Exec(ctx, fixture.sql, fixture.args...); err != nil {
			t.Fatal(err)
		}
	}
	space, err := spaces.NewService(NewSpaceRepository(sqlc.New(pool), pool)).CreateSpace(ctx, spaces.CreateSpaceInput{
		TenantID: tenant, Name: "Approval only", Slug: "knock-" + tenant.String(), MediaPlane: string(mediaplane.ProviderChalkSFU),
		AdmissionPolicy: json.RawMessage(`{"mode":"knock"}`), DefaultEpisodeDurationSeconds: 3600, MaximumEpisodeDurationSeconds: 86400,
		LingerWindowSeconds: 60, RequestKey: newTestID(t).String(),
	})
	if err != nil {
		t.Fatal(err)
	}
	repository := NewPublicInviteRepositoryWithPool(pool).WithEpisodeLifecycle(NewEpisodeLifecycleRepositoryWithMediaBinding(pool, waitingBinding{}))
	service := publicinvites.NewService(repository)
	invite, err := service.EnsureInvite(ctx, tenant, space.ID, account, publicinvites.AdmissionKnock)
	if err != nil {
		t.Fatal(err)
	}
	arrival, err := service.CreateArrival(ctx, publicinvites.CreateArrivalInput{
		TenantID: tenant, SpaceID: space.ID, Invite: publicinvites.Token{Handle: invite.Handle, Generation: invite.Generation}, InviteStateEpoch: invite.StateEpoch,
		IdentityMode: publicinvites.IdentityGuest, DisplayName: "Waiting guest", GuestCredential: []byte("capacity-wait-guest-credential"), IdempotencyKey: newTestID(t).String(),
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = service.CreateAdmissionRequest(ctx, publicinvites.CreateAdmissionRequestInput{ArrivalHandle: arrival.Arrival.ArrivalHandle, DisplayName: "Waiting guest"})
	if !errors.Is(err, mediaplane.ErrCapacityWait) {
		t.Fatalf("a guest knocking while room starts got %v, want the capacity wait", err)
	}
	var rows int
	if err := pool.QueryRow(ctx, "select count(*) from sfu_pending_demand where tenant_id = $1 and space_id = $2", tenant.Bytes(), space.ID.Bytes()).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 1 {
		t.Fatalf("a guest waiting at an approval-only Space left %d pending rows, want one so the controller opens room", rows)
	}
}
