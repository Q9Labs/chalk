-- +goose Up
-- The release that accepts the Focus capabilities is live everywhere, so owners can now hold them.
update space_roles
set capabilities = capabilities || array['focus.view', 'focus.manage', 'focus.exempt']::text[],
    updated_at = now()
where name = 'owner'
  and not (capabilities @> array['focus.view', 'focus.manage', 'focus.exempt']::text[]);

-- +goose Down
update space_roles
set capabilities = array(select capability from unnest(capabilities) as capability where capability not like 'focus.%'),
    updated_at = now()
where name = 'owner';
