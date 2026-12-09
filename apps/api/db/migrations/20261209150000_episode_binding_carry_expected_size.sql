-- +goose Up
-- Releases before this one move a live Episode by rewriting its binding through a struct that does not know
-- expected_participants, so the rewritten binding has lost it and the immutability fence would refuse the move,
-- stranding an Episode born on this release when its node is lost during a rolling deploy or after a rollback.
-- This trigger runs before the fence (triggers fire in name order) and carries the stored size into such a
-- move, so the fence sees it unchanged and the class keeps its size. A move that changes the size is still refused.
-- +goose StatementBegin
create function carry_episode_expected_participants()
returns trigger
language plpgsql
as $$
begin
    if jsonb_typeof(new.config_snapshot -> 'media_plane_binding') = 'object'
        and old.config_snapshot -> 'media_plane_binding' ? 'expected_participants'
        and not new.config_snapshot -> 'media_plane_binding' ? 'expected_participants' then
        new.config_snapshot := jsonb_set(new.config_snapshot, '{media_plane_binding,expected_participants}',
            old.config_snapshot -> 'media_plane_binding' -> 'expected_participants');
    end if;
    return new;
end;
$$;
-- +goose StatementEnd

create trigger episodes_carry_expected_participants
before update on episodes
for each row execute function carry_episode_expected_participants();

-- +goose Down
-- Roll back only once no live Episode carries expected_participants, or an older replica's move of one is refused.
drop trigger episodes_carry_expected_participants on episodes;
drop function carry_episode_expected_participants();
