package postgres

import (
	"errors"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/accessgrants"
	"github.com/q9labs/chalk/apps/api/internal/synctokens"
)

// A participant admitted but not yet active (status joining, pending join seat) whose SFU session
// closed as never_connected still holds its media token. The token-keyed replacement the access
// grant endpoint runs for that resume must work for a joining participant exactly as for an active one.
func TestJoiningParticipantMediaConnectionReplacementIsTokenKeyedAndReplayed(t *testing.T) {
	seat := newJoiningSeat(t)
	ctx, pool, repository := seat.ctx, seat.pool, seat.repository
	tenantID, spaceID, episodeID, participantID := seat.input.TenantID, seat.input.SpaceID, seat.input.EpisodeID, seat.input.ParticipantID
	admission := seat.admit(t)
	generation := admission.Participant.Generation
	var status string
	if err := pool.QueryRow(ctx, `select status from participants where id = $1`, participantID.Bytes()).Scan(&status); err != nil || status != "joining" {
		t.Fatalf("participant status = %q, err = %v, want joining", status, err)
	}

	key := synctokens.SubjectKey{TenantID: tenantID, SpaceID: spaceID, EpisodeID: episodeID, ParticipantID: participantID}
	subject := accessgrants.Subject{TenantID: tenantID, SpaceID: spaceID, EpisodeID: episodeID, ParticipantID: participantID, ParticipantGeneration: generation, Provider: accessgrants.ProviderChalkSFU, ConnectionID: "sfu-gone"}
	active := accessgrants.NewActiveAuthorizer(repository)
	if _, ok, err := active.AuthorizeActiveParticipant(ctx, subject); err != nil || !ok {
		t.Fatalf("authorization of a joining participant: ok=%v err=%v", ok, err)
	}
	if err := repository.SetParticipantMediaConnection(ctx, key, generation, "sfu-gone"); err != nil {
		t.Fatalf("bind first connection: %v", err)
	}

	hash := accessgrants.RefreshRequestHash("the stored media token")
	reservation := "replacement:reserved"
	if err := repository.ReserveParticipantMediaRefresh(ctx, key, generation, "sfu-gone", reservation, hash); err != nil {
		t.Fatalf("reserve replacement of a joining participant: %v", err)
	}
	if err := repository.ReserveParticipantMediaRefresh(ctx, key, generation, "sfu-gone", reservation, hash); !errors.Is(err, accessgrants.ErrRefreshPending) {
		t.Fatalf("overlapping identical reservation = %v, want refresh pending", err)
	}
	if stored, err := repository.LoadParticipantMediaRefresh(ctx, key, generation, hash); err != nil || stored != nil {
		t.Fatalf("replay before completion = %v, err = %v", stored, err)
	}

	replay := accessgrants.RefreshReplay{RequestHash: hash, Ciphertext: []byte("sealed response")}
	if err := repository.CompleteParticipantMediaRefresh(ctx, key, generation, reservation, "sfu-new", replay); err != nil {
		t.Fatalf("complete replacement of a joining participant: %v", err)
	}
	stored, err := repository.LoadParticipantMediaRefresh(ctx, key, generation, hash)
	if err != nil || stored == nil || string(stored.Ciphertext) != "sealed response" {
		t.Fatalf("identical resume must replay the stored response: %v, err = %v", stored, err)
	}
	if err := repository.ReserveParticipantMediaRefresh(ctx, key, generation, "sfu-gone", reservation, hash); !errors.Is(err, accessgrants.ErrRefreshPending) {
		t.Fatalf("identical reservation after completion = %v, want refresh pending so it retries into the replay", err)
	}
	other := accessgrants.RefreshRequestHash("a different media token of the replaced connection")
	if err := repository.ReserveParticipantMediaRefresh(ctx, key, generation, "sfu-gone", "replacement:other", other); !errors.Is(err, accessgrants.ErrConnectionSuperseded) {
		t.Fatalf("different token from the replaced connection = %v, want superseded", err)
	}
	var bound string
	if err := pool.QueryRow(ctx, `select media_connection_id from participants where id = $1`, participantID.Bytes()).Scan(&bound); err != nil || bound != "sfu-new" {
		t.Fatalf("bound connection = %q, err = %v, want sfu-new", bound, err)
	}

	// Only a lease that ran out reads as lapsed: a Leave and a host removal both record 'left'.
	for _, seat := range []struct {
		status, reason string
		generation     int64
		lapsed         bool
	}{
		{"joining", "", generation, false},
		{"left", "left", generation, false},
		{"left", "episode_ended", generation, false},
		{"left", "presence_expired", generation, true},
		{"left", "presence_expired", generation + 1, false},
	} {
		if _, err := pool.Exec(ctx, `update participants set status = $2, last_left_reason = nullif($3, '') where id = $1`, participantID.Bytes(), seat.status, seat.reason); err != nil {
			t.Fatalf("set seat %s/%s: %v", seat.status, seat.reason, err)
		}
		if lapsed, err := repository.ParticipantSeatLapsed(ctx, key, seat.generation); err != nil || lapsed != seat.lapsed {
			t.Fatalf("seat %s/%s generation %d lapsed = %v, err = %v, want %v", seat.status, seat.reason, seat.generation, lapsed, err, seat.lapsed)
		}
	}
}
