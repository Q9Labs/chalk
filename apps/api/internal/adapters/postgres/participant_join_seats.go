package postgres

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
)

// Two minutes covers the supported 60-second SDK startup plus admission and response time.
func createParticipantJoinSeat(ctx context.Context, tx pgx.Tx, participant sqlc.Participant) error {
	_, err := tx.Exec(ctx, `insert into participant_join_seats
        (tenant_id, space_id, episode_id, participant_id, generation, state, expires_at)
        values ($1,$2,$3,$4,$5,'pending',now()+interval '2 minutes')`,
		participant.TenantID, participant.SpaceID, participant.EpisodeID, participant.ID, participant.Generation)
	if err != nil {
		return fmt.Errorf("create pending participant join: %w", err)
	}
	return nil
}

// repeatParticipantJoinSeat answers a repeated admission. A seat nobody has entered stays as it is, unless the caller starts over.
// The caller already holds the Episode authority lock and participant lock.
func repeatParticipantJoinSeat(ctx context.Context, tx pgx.Tx, participant sqlc.Participant, startOver bool) error {
	action := "repeat"
	if startOver {
		action = "retry"
	}
	var state string
	err := tx.QueryRow(ctx, `select transition_participant_join_seat($1,$2,$3,$4,$5,$6)`,
		participant.TenantID, participant.SpaceID, participant.EpisodeID, participant.ID, participant.Generation, action).Scan(&state)
	if err != nil {
		return fmt.Errorf("repeat pending participant join: %w", err)
	}
	switch state {
	case "legacy", "pending", "joined":
		return nil
	case "episode_ended":
		return episodes.ErrEpisodeNotActive
	case "capacity_exceeded":
		return episodes.ErrCapacityExceeded
	default:
		return episodes.ErrParticipantNotActive
	}
}

// earlierAnswer is the answer a repeated request kept the seat for, or nil when the seat started over or somebody has entered.
func earlierAnswer(before, after sqlc.Participant) *episodes.EarlierAnswer {
	if after.Status != episodes.ParticipantStatusJoining || after.Generation != before.Generation {
		return nil
	}
	if before.MediaConnectionGeneration.Int64 != before.Generation {
		return &episodes.EarlierAnswer{}
	}
	return &episodes.EarlierAnswer{ConnectionID: before.MediaConnectionID.String}
}

func (r EpisodeLifecycleRepository) CancelParticipantJoin(ctx context.Context, input episodes.CancelParticipantJoinInput) (bool, error) {
	var state string
	err := r.transaction(ctx, func(_ *sqlc.Queries, tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `select transition_participant_join_seat($1,$2,$3,$4,$5,'cancel',$6)`,
			uuid(input.TenantID), uuid(input.SpaceID), uuid(input.EpisodeID), uuid(input.ParticipantID), input.ParticipantGeneration, input.MediaConnectionID).Scan(&state)
		if err != nil {
			return fmt.Errorf("cancel pending participant join: %w", err)
		}
		return nil
	})
	return state == "cancelled" || state == "expired" || state == "left", err
}
