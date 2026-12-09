-- +goose Up
-- Releases before this one move a live Episode by rewriting its binding through a struct that does not
-- know expected_participants (and the one before that, selected_by), so the rewritten binding has lost
-- them. The fence accepts that difference (either field dropped, never changed or added) so a rolling
-- deploy or a rollback cannot strand an Episode born on this release when its node is lost.
-- +goose StatementBegin
create or replace function protect_immutable_episode_policy()
returns trigger
language plpgsql
as $$
declare
    old_binding jsonb := old.config_snapshot -> 'media_plane_binding';
    new_binding jsonb := new.config_snapshot -> 'media_plane_binding';
    placement constant text[] := array['node', 'node_incarnation', 'placement_reason', 'generation', 'previous_allocations'];
    droppable constant text[] := array['selected_by', 'expected_participants'];
begin
    if new.config_snapshot is distinct from old.config_snapshot then
        if not coalesce(
            (new.config_snapshot - 'media_plane_binding') = (old.config_snapshot - 'media_plane_binding')
            and jsonb_typeof(old_binding) = 'object'
            and jsonb_typeof(new_binding) = 'object'
            and old_binding ->> 'provider' = 'chalk_sfu'
            and (new_binding - placement - droppable) = (old_binding - placement - droppable)
            and ((not new_binding ? 'selected_by') or new_binding -> 'selected_by' = old_binding -> 'selected_by')
            and ((not new_binding ? 'expected_participants') or new_binding -> 'expected_participants' = old_binding -> 'expected_participants')
            and coalesce((new_binding ->> 'generation')::bigint, 0) = coalesce((old_binding ->> 'generation')::bigint, 0) + 1,
            false
        ) then
            raise exception 'Episode config_snapshot is immutable';
        end if;
    end if;

    if new.deadline_at is distinct from old.deadline_at
        then
        if new.deadline_generation <> old.deadline_generation + 1 then
            raise exception 'Episode deadline mutation must advance generation exactly once';
        end if;
    elsif new.deadline_generation is distinct from old.deadline_generation then
            raise exception 'Episode deadline generation cannot change without a deadline mutation';
    end if;

    return new;
end;
$$;
-- +goose StatementEnd

-- +goose Down
-- Back to the fence that accepts only a dropped selected_by. Roll back only once no live Episode carries
-- expected_participants, or an older replica's move of one is refused.
-- +goose StatementBegin
create or replace function protect_immutable_episode_policy()
returns trigger
language plpgsql
as $$
declare
    old_binding jsonb := old.config_snapshot -> 'media_plane_binding';
    new_binding jsonb := new.config_snapshot -> 'media_plane_binding';
    placement constant text[] := array['node', 'node_incarnation', 'placement_reason', 'generation', 'previous_allocations'];
begin
    if new.config_snapshot is distinct from old.config_snapshot then
        if not coalesce(
            (new.config_snapshot - 'media_plane_binding') = (old.config_snapshot - 'media_plane_binding')
            and jsonb_typeof(old_binding) = 'object'
            and jsonb_typeof(new_binding) = 'object'
            and old_binding ->> 'provider' = 'chalk_sfu'
            and ((new_binding - placement) = (old_binding - placement)
                 or (new_binding - placement) = (old_binding - placement - 'selected_by'))
            and coalesce((new_binding ->> 'generation')::bigint, 0) = coalesce((old_binding ->> 'generation')::bigint, 0) + 1,
            false
        ) then
            raise exception 'Episode config_snapshot is immutable';
        end if;
    end if;

    if new.deadline_at is distinct from old.deadline_at
        then
        if new.deadline_generation <> old.deadline_generation + 1 then
            raise exception 'Episode deadline mutation must advance generation exactly once';
        end if;
    elsif new.deadline_generation is distinct from old.deadline_generation then
            raise exception 'Episode deadline generation cannot change without a deadline mutation';
    end if;

    return new;
end;
$$;
-- +goose StatementEnd
