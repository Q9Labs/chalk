-- +goose Up
-- A class of 100 people with a microphone, a camera and one shared tab with its sound needs about 60 KB. Both statements
-- run in one transaction. NOT VALID skips the scan of every stored row under the table's lock; those rows all passed the
-- smaller limit.
set local lock_timeout = '5s';

alter table provider_operation_observations drop constraint provider_operation_observations_publications_check;
alter table provider_operation_observations add constraint provider_operation_observations_publications_check check (
    jsonb_typeof(publications) = 'array' and octet_length(publications::text) <= 65536
) not valid;

-- +goose Down
-- The previous API works with the larger limit, so going back does not need this. Lists already stored over 16 KB stay.
set local lock_timeout = '5s';

alter table provider_operation_observations drop constraint provider_operation_observations_publications_check;
alter table provider_operation_observations add constraint provider_operation_observations_publications_check check (
    jsonb_typeof(publications) = 'array' and octet_length(publications::text) <= 16384
) not valid;
