-- +goose Up
-- Starting a recording export now needs recordings:write. Until this release recordings:read was enough, so every key
-- that could export keeps doing so. Nothing else checks recordings:write.
update api_keys
set scopes = array_append(scopes, 'recordings:write')
where 'recordings:read' = any (scopes)
  and not 'recordings:write' = any (scopes);

-- +goose Down
-- The earlier release never checks recordings:write, and a key that was given it here looks the same as one created with it.
select 1;
