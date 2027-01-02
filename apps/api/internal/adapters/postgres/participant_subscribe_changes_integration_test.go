package postgres

import (
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/accessgrants"
)

// The count must rise on every gain and loss of subscribe, and only then: it orders the publication lists an SDK accepts.
func TestASeatCountsTheChangesOfItsSubscribeCapability(t *testing.T) {
	seat := newJoiningSeat(t)
	generation := seat.admit(t).Participant.Generation
	subject := accessgrants.Subject{TenantID: seat.input.TenantID, SpaceID: seat.input.SpaceID, EpisodeID: seat.input.EpisodeID, ParticipantID: seat.input.ParticipantID, ParticipantGeneration: generation, Provider: accessgrants.ProviderChalkSFU, ConnectionID: "sfu"}
	for _, step := range []struct {
		capabilities []string
		want         int64
	}{
		{[]string{"publishAudio", "subscribe"}, 0},
		{[]string{"publishAudio"}, 1},
		{[]string{"publishAudio", "publishVideo"}, 1},
		{[]string{"publishAudio", "subscribe"}, 2},
	} {
		if _, err := seat.pool.Exec(seat.ctx, `update participants set capabilities = $2 where id = $1`, seat.input.ParticipantID.Bytes(), step.capabilities); err != nil {
			t.Fatal(err)
		}
		role, active, err := accessgrants.NewActiveAuthorizer(seat.repository).AuthorizeActiveParticipant(seat.ctx, subject)
		if err != nil || !active || role.SubscribeChanges != step.want {
			t.Fatalf("with %v: %+v, active %v, error %v, want %d changes", step.capabilities, role, active, err, step.want)
		}
	}
}
