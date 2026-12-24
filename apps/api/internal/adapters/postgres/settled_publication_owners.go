package postgres

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// SettledPublicationOwners returns the owners who have left and whose tracks no removal has to close any more. Sync marks
// somebody left in the same transaction that queues their removal, so a person who left without one never needed one.
// Somebody whose removals are all waiting or failed stays out of the answer.
func (r ProviderOperationRepository) SettledPublicationOwners(ctx context.Context, tenantID, episodeID utilities.ID, owners []utilities.ID) ([]utilities.ID, error) {
	ids := make([]pgtype.UUID, len(owners))
	for index, owner := range owners {
		ids[index] = uuid(owner)
	}
	return r.queries.SettledPublicationOwners(ctx, providerObservationIdentityParams{TenantID: uuid(tenantID), EpisodeID: uuid(episodeID)}, ids)
}

func (q *providerOperationQueries) SettledPublicationOwners(ctx context.Context, arg providerObservationIdentityParams, owners []pgtype.UUID) ([]utilities.ID, error) {
	const query = `select participants.id
from participants
where participants.tenant_id = $1 and participants.episode_id = $2 and participants.id = any($3::uuid[])
  and participants.status = 'left'
  and coalesce((
    select bool_or(removal.status = 'applied' and removal.target_participant_generation = participants.generation)
    from sync_external_operations removal
    where removal.tenant_id = participants.tenant_id and removal.episode_id = participants.episode_id
      and removal.operation_name = 'remove_participant' and removal.target_participant_id = participants.id
  ), true)`
	rows, err := q.db.Query(ctx, query, arg.TenantID, arg.EpisodeID, owners)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (utilities.ID, error) {
		var id pgtype.UUID
		err := row.Scan(&id)
		return utilities.IDFromBytes(id.Bytes), err
	})
}
