package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// FirstJoinPlacement reports whether the Episode's placement is still provisional, waiting for its
// first device join (see mediaplane.PlacedAtFirstJoin), the class's booked headcount then, and the
// stored binding's generation, so a caller holding an older read can tell it moved since.
func (r EpisodeRecovery) FirstJoinPlacement(ctx context.Context, tenantID, episodeID utilities.ID) (booked int, pending bool, generation int64, err error) {
	var marked *int32
	err = r.db.QueryRow(ctx, `
select placement.booked, coalesce((episode.config_snapshot->'media_plane_binding'->>'generation')::bigint, 0)
from episodes episode
left join episode_first_join_placements placement on placement.episode_id = episode.id
where episode.tenant_id = $1 and episode.id = $2`, uuid(tenantID), uuid(episodeID)).Scan(&marked, &generation)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, 0, episodes.ErrEpisodeNotFound
	}
	if err != nil {
		return 0, false, 0, fmt.Errorf("read the Episode's first join placement: %w", err)
	}
	if marked == nil {
		return 0, false, generation, nil
	}
	return int(*marked), true, generation, nil
}

// SettleFirstJoinPlacement ends the Episode's provisional placement for its first device join, in
// one statement: it deletes the mark and, when next is not nil, moves the binding to next exactly
// as MoveBinding does, from generation 0 and with the retirement debt of the provisional allocation.
// Concurrent first joins serialize on the mark's row lock, so only the first claims it: a later one
// claims nothing, moves nothing, and follows the stored binding. A binding a recovery moved first
// (generation above 0) is left where it is; the mark is claimed all the same.
func (r EpisodeRecovery) SettleFirstJoinPlacement(ctx context.Context, tenantID, episodeID utilities.ID, next *mediaplane.Binding) (claimed, moved bool, err error) {
	var encoded any
	var nodes, incarnations []string
	var generation int64
	if next != nil {
		if err := next.Validate(); err != nil || next.Generation != 1 {
			return false, false, mediaplane.ErrInvalidBinding
		}
		raw, err := json.Marshal(next)
		if err != nil {
			return false, false, fmt.Errorf("encode Episode media plane binding: %w", err)
		}
		encoded, generation = raw, next.Generation
		for _, owed := range next.Retirements() {
			nodes, incarnations = append(nodes, owed.Node), append(incarnations, owed.Incarnation)
		}
	}
	var claims, moves int
	err = r.db.QueryRow(ctx, `
with claimed as (
    delete from episode_first_join_placements
    where tenant_id = $1 and episode_id = $2
    returning episode_id
), moved as (
    update episodes
    set config_snapshot = jsonb_set(config_snapshot, '{media_plane_binding}', $3::jsonb)
    where $3::jsonb is not null and tenant_id = $1 and id = $2 and status = 'active'
      and id in (select episode_id from claimed)
      and config_snapshot->'media_plane_binding'->>'provider' = $8::text
      and coalesce((config_snapshot->'media_plane_binding'->>'generation')::bigint, 0) = 0
    returning tenant_id, id
), owed as (
    insert into sfu_retirement_debts (tenant_id, episode_id, node, incarnation, generation)
    select moved.tenant_id, moved.id, owed.node, owed.incarnation, $4
    from moved, unnest($5::text[], $6::text[]) as owed(node, incarnation)
    on conflict (tenant_id, episode_id, node, incarnation)
    do update set generation = greatest(sfu_retirement_debts.generation, excluded.generation), next_attempt_at = now()
), woke as (
    select pg_notify($7::text, '') from moved
)
select (select count(*) from claimed), (select count(*) from moved) + 0 * (select count(*) from woke)`,
		uuid(tenantID), uuid(episodeID), encoded, generation, nodes, incarnations, sfufleet.DemandChannel, mediaplane.ProviderChalkSFU.SettingName()).Scan(&claims, &moves)
	if err != nil {
		return false, false, fmt.Errorf("settle the Episode's first join placement: %w", mapSFUWindowBindingError(err))
	}
	return claims == 1, moves == 1, nil
}
