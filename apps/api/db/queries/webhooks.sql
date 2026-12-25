-- name: EnsureWebhookTenantState :exec
insert into webhook_tenant_state (tenant_id)
values (sqlc.arg(tenant_id))
on conflict (tenant_id) do nothing;

-- name: LockWebhookTenantState :exec
select tenant_id
from webhook_tenant_state
where tenant_id = sqlc.arg(tenant_id)
for update;

-- name: LockWebhookTenantStateForShare :exec
select tenant_id
from webhook_tenant_state
where tenant_id = sqlc.arg(tenant_id)
for share;

-- name: CountWebhookEndpoints :one
select count(*)::integer
from webhook_endpoints
where tenant_id = sqlc.arg(tenant_id) and deleted_at is null;

-- name: InsertWebhookEndpoint :one
insert into webhook_endpoints (
    id, tenant_id, name, enabled, revision, current_target_revision,
    current_secret_ciphertext, created_by_user_id
) values (
    sqlc.arg(id), sqlc.arg(tenant_id), sqlc.arg(name), sqlc.arg(enabled), 1, 1,
    sqlc.arg(current_secret_ciphertext), sqlc.narg(created_by_user_id)
)
returning *;

-- name: InsertWebhookEndpointRevision :one
insert into webhook_endpoint_revisions (
    id, tenant_id, endpoint_id, revision, url_ciphertext, url_redacted, api_version, event_types
) values (
    sqlc.arg(id), sqlc.arg(tenant_id), sqlc.arg(endpoint_id), sqlc.arg(revision),
    sqlc.arg(url_ciphertext), sqlc.arg(url_redacted), sqlc.arg(api_version), sqlc.arg(event_types)
)
returning *;

-- name: GetWebhookEndpoint :one
select e.*, r.id as target_revision_id, r.url_redacted, r.url_ciphertext, r.api_version, r.event_types
from webhook_endpoints e
join webhook_endpoint_revisions r
  on r.tenant_id = e.tenant_id and r.endpoint_id = e.id and r.revision = e.current_target_revision
where e.tenant_id = sqlc.arg(tenant_id) and e.id = sqlc.arg(endpoint_id) and e.deleted_at is null;

-- name: ListWebhookEndpoints :many
select e.*, r.url_redacted, r.api_version, r.event_types
from webhook_endpoints e
join webhook_endpoint_revisions r
  on r.tenant_id = e.tenant_id and r.endpoint_id = e.id and r.revision = e.current_target_revision
where e.tenant_id = sqlc.arg(tenant_id) and e.deleted_at is null
  and (not sqlc.arg(cursor_set)::boolean or (e.created_at, e.id) < (sqlc.arg(cursor_created_at)::timestamptz, sqlc.arg(cursor_id)::uuid))
order by e.created_at desc, e.id desc
limit sqlc.arg(page_size)::integer;

-- name: UpdateWebhookEndpoint :one
update webhook_endpoints
set name = sqlc.arg(name), enabled = sqlc.arg(enabled), revision = revision + 1,
    current_target_revision = sqlc.arg(current_target_revision), updated_at = now()
where tenant_id = sqlc.arg(tenant_id) and id = sqlc.arg(endpoint_id)
  and revision = sqlc.arg(expected_revision) and deleted_at is null
returning *;

-- name: CancelWebhookDeliveriesForOldTarget :execrows
update webhook_deliveries
set state = 'canceled', next_attempt_at = null, terminal_at = now(), updated_at = now(),
    lease_token = null, lease_owner = null, lease_expires_at = null
where tenant_id = sqlc.arg(tenant_id) and endpoint_id = sqlc.arg(endpoint_id)
  and endpoint_revision <> sqlc.arg(current_target_revision)
  and state in ('pending', 'retry_wait', 'delivering');

-- name: DestroyOldWebhookTargetURLs :execrows
update webhook_endpoint_revisions
set url_ciphertext = null, url_destroyed_at = now()
where tenant_id = sqlc.arg(tenant_id) and endpoint_id = sqlc.arg(endpoint_id)
  and revision <> sqlc.arg(current_target_revision) and url_ciphertext is not null;

-- name: DeleteWebhookEndpoint :one
update webhook_endpoints
set enabled = false, revision = revision + 1, current_secret_ciphertext = null,
    previous_secret_ciphertext = null, previous_secret_expires_at = null,
    deleted_at = now(), updated_at = now()
where tenant_id = sqlc.arg(tenant_id) and id = sqlc.arg(endpoint_id)
  and revision = sqlc.arg(expected_revision) and deleted_at is null
returning id;

-- name: CancelWebhookEndpointDeliveries :execrows
update webhook_deliveries
set state = 'canceled', next_attempt_at = null, terminal_at = now(), updated_at = now(),
    lease_token = null, lease_owner = null, lease_expires_at = null
where tenant_id = sqlc.arg(tenant_id) and endpoint_id = sqlc.arg(endpoint_id)
  and state in ('pending', 'retry_wait', 'delivering');

-- name: DestroyWebhookEndpointURLs :execrows
update webhook_endpoint_revisions
set url_ciphertext = null, url_destroyed_at = now()
where tenant_id = sqlc.arg(tenant_id) and endpoint_id = sqlc.arg(endpoint_id)
  and url_ciphertext is not null;

-- name: RotateWebhookEndpointSecret :one
update webhook_endpoints
set previous_secret_ciphertext = case when sqlc.arg(revoke_previous)::boolean then null else current_secret_ciphertext end,
    previous_secret_expires_at = case when sqlc.arg(revoke_previous)::boolean then null else now() + interval '24 hours' end,
    current_secret_ciphertext = sqlc.arg(current_secret_ciphertext), updated_at = now()
where tenant_id = sqlc.arg(tenant_id) and id = sqlc.arg(endpoint_id) and deleted_at is null
returning id, revision, previous_secret_expires_at;

-- name: InsertWebhookEvent :one
insert into webhook_events (
    id, tenant_id, event_name, api_version, occurred_at, body, body_sha256,
    semantic_transition_key, resource_type, resource_id, linked_user_id,
    journey_id, parent_journey_event_id, producing_trace_id, producing_span_id
) values (
    sqlc.arg(id), sqlc.arg(tenant_id), sqlc.arg(event_name), sqlc.arg(api_version),
    sqlc.arg(occurred_at), sqlc.arg(body), sqlc.arg(body_sha256), sqlc.arg(semantic_transition_key),
    sqlc.arg(resource_type), sqlc.arg(resource_id), sqlc.narg(linked_user_id),
    sqlc.arg(journey_id), sqlc.narg(parent_journey_event_id), sqlc.narg(producing_trace_id), sqlc.narg(producing_span_id)
)
on conflict (tenant_id, semantic_transition_key, api_version) do nothing
returning *;

-- name: ListMatchingWebhookTargets :many
select e.id as endpoint_id, r.id as endpoint_revision_id, r.revision
from webhook_endpoints e
join webhook_endpoint_revisions r
  on r.tenant_id = e.tenant_id and r.endpoint_id = e.id and r.revision = e.current_target_revision
where e.tenant_id = sqlc.arg(tenant_id) and e.enabled and e.deleted_at is null
  and r.api_version = sqlc.arg(api_version) and sqlc.arg(event_name)::text = any(r.event_types)
order by e.created_at, e.id;

-- name: InsertWebhookDelivery :one
insert into webhook_deliveries (
    id, tenant_id, event_id, endpoint_id, endpoint_revision_id, endpoint_revision,
    state, next_attempt_at, queued_journey_event_id, parent_delivery_id
) values (
    sqlc.arg(id), sqlc.arg(tenant_id), sqlc.arg(event_id), sqlc.arg(endpoint_id),
    sqlc.arg(endpoint_revision_id), sqlc.arg(endpoint_revision), 'pending',
    sqlc.arg(next_attempt_at), sqlc.arg(queued_journey_event_id), sqlc.narg(parent_delivery_id)
)
returning *;

-- name: ListWebhookDeliveries :many
select d.*, e.event_name
from webhook_deliveries d join webhook_events e
  on e.tenant_id = d.tenant_id and e.id = d.event_id
where d.tenant_id = sqlc.arg(tenant_id) and d.endpoint_id = sqlc.arg(endpoint_id)
  and (coalesce(cardinality(sqlc.arg(states)::text[]), 0) = 0 or d.state = any(sqlc.arg(states)::text[]))
  and (coalesce(cardinality(sqlc.arg(event_types)::text[]), 0) = 0 or e.event_name = any(sqlc.arg(event_types)::text[]))
  and (not sqlc.arg(cursor_set)::boolean or (d.created_at, d.id) < (sqlc.arg(cursor_created_at)::timestamptz, sqlc.arg(cursor_id)::uuid))
order by d.created_at desc, d.id desc
limit sqlc.arg(page_size)::integer;

-- name: GetWebhookDelivery :one
select d.*, e.event_name, e.api_version, e.body, e.erased_at, e.journey_id, e.occurred_at
from webhook_deliveries d join webhook_events e
  on e.tenant_id = d.tenant_id and e.id = d.event_id
where d.tenant_id = sqlc.arg(tenant_id) and d.endpoint_id = sqlc.arg(endpoint_id) and d.id = sqlc.arg(delivery_id);

-- name: ListWebhookDeliveryAttempts :many
select * from webhook_delivery_attempts
where tenant_id = sqlc.arg(tenant_id) and delivery_id = sqlc.arg(delivery_id)
order by attempt_number;

-- name: LockDueWebhookTenants :many
-- Locks the tenants a claim may take from until its transaction ends, least recently claimed first, and returns their
-- endpoints with due work and a free slot. A tenant another replica is claiming from is skipped. It steps from the first
-- queued delivery of one endpoint to that of the next, so its cost follows the endpoints and not the backlog.
-- Queued rows are matched by next_attempt_at, which only they have, and not by state. That rules out
-- webhook_deliveries_claim_idx: with statistics from before a burst the planner took it for empty and read the whole
-- backlog once per endpoint.
with recursive queued_endpoint as (
    (select d.tenant_id, d.endpoint_id, d.next_attempt_at from webhook_deliveries d
     where d.next_attempt_at is not null and d.attempt_count < 11
       and (select x.next_attempt_at from webhook_deliveries x where x.state in ('pending', 'retry_wait') order by x.next_attempt_at limit 1) <= now()
     order by d.tenant_id, d.endpoint_id, d.next_attempt_at limit 1)
    union all
    select n.tenant_id, n.endpoint_id, n.next_attempt_at
    from queued_endpoint q cross join lateral (
        select d.tenant_id, d.endpoint_id, d.next_attempt_at from webhook_deliveries d
        where d.next_attempt_at is not null and d.attempt_count < 11
          and (d.tenant_id, d.endpoint_id) > (q.tenant_id, q.endpoint_id)
        order by d.tenant_id, d.endpoint_id, d.next_attempt_at limit 1
    ) n
), endpoint_active as materialized (
    select tenant_id, endpoint_id, count(*) as active from webhook_deliveries
    where state = 'delivering' group by tenant_id, endpoint_id
), due_endpoint as materialized (
    select q.tenant_id, q.endpoint_id
    from queued_endpoint q left join endpoint_active a on a.tenant_id = q.tenant_id and a.endpoint_id = q.endpoint_id
    where q.next_attempt_at <= now() and coalesce(a.active, 0) < 4
), due_tenant as materialized (
    select s.tenant_id from webhook_tenant_state s
    where s.tenant_id in (select e.tenant_id from due_endpoint e)
      and (select coalesce(sum(a.active), 0) from endpoint_active a where a.tenant_id = s.tenant_id) < 20
    order by s.updated_at, s.tenant_id
), locked_tenant as materialized (
    select t.tenant_id from due_tenant t
    where pg_try_advisory_xact_lock(hashtextextended(t.tenant_id::text, 0))
    limit sqlc.arg(batch_size)::integer
)
select e.tenant_id, e.endpoint_id from due_endpoint e join locked_tenant t on t.tenant_id = e.tenant_id;

-- name: ClaimWebhookDeliveries :many
-- Runs after LockDueWebhookTenants in the same transaction. Its snapshot is newer than the tenant locks, so the counts
-- include every claim another replica committed and the caps hold: 4 active per endpoint and 20 per tenant.
-- A row that was claimed, canceled or erased since the snapshot has a lease or an end, so the lock step drops it.
with target as (
    select unnest(sqlc.arg(tenant_ids)::uuid[]) as tenant_id, unnest(sqlc.arg(endpoint_ids)::uuid[]) as endpoint_id
), endpoint_active as materialized (
    select tenant_id, endpoint_id, count(*) as active from webhook_deliveries
    where state = 'delivering' group by tenant_id, endpoint_id
), endpoint_ranked as (
    select d.*, row_number() over (partition by d.tenant_id, d.endpoint_id order by d.next_attempt_at, d.created_at, d.id) as endpoint_rank
    from target t cross join lateral (
        select x.tenant_id, x.endpoint_id, x.id, x.next_attempt_at, x.created_at from webhook_deliveries x
        where x.tenant_id = t.tenant_id and x.endpoint_id = t.endpoint_id
          and x.next_attempt_at is not null and x.attempt_count < 11
        order by x.next_attempt_at, x.created_at, x.id
        limit 4
    ) d
), ranked as (
    select e.tenant_id, e.id,
      row_number() over (partition by e.tenant_id order by e.next_attempt_at, e.created_at, e.id) as tenant_rank,
      (select coalesce(sum(a.active), 0) from endpoint_active a where a.tenant_id = e.tenant_id) as tenant_active
    from endpoint_ranked e left join endpoint_active a on a.tenant_id = e.tenant_id and a.endpoint_id = e.endpoint_id
    where e.next_attempt_at <= now() and e.endpoint_rank <= 4 - coalesce(a.active, 0)
), candidates as (
    select d.tenant_id, d.id
    from ranked r
    join webhook_deliveries d on d.tenant_id = r.tenant_id and d.id = r.id
    join webhook_tenant_state s on s.tenant_id = r.tenant_id
    where r.tenant_rank <= 20 - r.tenant_active
      and d.lease_token is null and d.terminal_at is null
    order by r.tenant_rank, s.updated_at, d.next_attempt_at, d.tenant_id, d.endpoint_id, d.created_at
    for update of d skip locked
    limit sqlc.arg(batch_size)::integer
)
update webhook_deliveries d
set state = 'delivering', next_attempt_at = null, attempt_count = attempt_count + 1,
    lease_token = sqlc.arg(lease_token), lease_owner = sqlc.arg(lease_owner),
    lease_expires_at = now()+make_interval(secs => sqlc.arg(lease_duration_seconds)::integer), updated_at = now()
from candidates c
where d.tenant_id = c.tenant_id and d.id = c.id
returning d.*;

-- name: TouchClaimedWebhookTenants :exec
-- Moves the claimed tenants to the back of the claim order. Event producers share-lock these rows, so this runs after
-- the claim commits instead of holding them for the whole claim. Replicas lock the rows in one order.
with claimed as (
    select s.tenant_id from webhook_tenant_state s
    where s.tenant_id = any(sqlc.arg(tenant_ids)::uuid[])
    order by s.tenant_id for no key update
)
update webhook_tenant_state s set updated_at = clock_timestamp() from claimed c where s.tenant_id = c.tenant_id;

-- name: EraseWebhookEventsForUser :execrows
with erased as (
    update webhook_events set body = null, erased_at = now()
    where linked_user_id = sqlc.arg(user_id) and erased_at is null
    returning tenant_id, id
)
update webhook_deliveries d
set state = 'erased', next_attempt_at = null, terminal_at = now(), updated_at = now(),
    lease_token = null, lease_owner = null, lease_expires_at = null
from erased e
where d.tenant_id = e.tenant_id and d.event_id = e.id and d.state in ('pending', 'retry_wait', 'delivering');

-- name: CleanupExpiredWebhookAttempts :execrows
with expired as (
    select a.tenant_id, a.id from webhook_delivery_attempts a join webhook_deliveries d
      on d.tenant_id=a.tenant_id and d.id=a.delivery_id join webhook_events e
      on e.tenant_id=d.tenant_id and e.id=d.event_id
    where e.occurred_at < now() - interval '30 days' order by e.occurred_at limit 1000
)
delete from webhook_delivery_attempts a using expired x where a.tenant_id=x.tenant_id and a.id=x.id;

-- name: CleanupExpiredWebhookDeliveries :execrows
with expired as (
    select d.tenant_id,d.id from webhook_deliveries d join webhook_events e
      on e.tenant_id=d.tenant_id and e.id=d.event_id
    where e.occurred_at < now() - interval '30 days' and not exists (
      select 1 from webhook_delivery_attempts a where a.tenant_id=d.tenant_id and a.delivery_id=d.id
    ) order by e.occurred_at limit 1000
)
delete from webhook_deliveries d using expired x where d.tenant_id=x.tenant_id and d.id=x.id;

-- name: CleanupExpiredWebhookEvents :execrows
with expired as (
    select e.tenant_id,e.id from webhook_events e where e.occurred_at < now()-interval '30 days'
      and not exists(select 1 from webhook_deliveries d where d.tenant_id=e.tenant_id and d.event_id=e.id)
    order by e.occurred_at limit 1000
)
delete from webhook_events e using expired x where e.tenant_id=x.tenant_id and e.id=x.id;

-- name: CleanupExpiredWebhookIdempotency :execrows
update webhook_idempotency_records set response_ciphertext=null where ctid in (
  select ctid from webhook_idempotency_records
  where expires_at < now() and response_ciphertext is not null
  order by expires_at limit 1000
);

-- name: CleanupExpiredWebhookPreviousSecrets :execrows
update webhook_endpoints set previous_secret_ciphertext=null,previous_secret_expires_at=null,updated_at=now()
where ctid in (
  select ctid from webhook_endpoints
  where previous_secret_expires_at<=now() and previous_secret_ciphertext is not null
  order by previous_secret_expires_at limit 1000
);

-- name: CleanupDeletedWebhookEndpoints :execrows
delete from webhook_endpoints where ctid in (
  select e.ctid from webhook_endpoints e
  where e.deleted_at<now()-interval '30 days'
    and not exists (select 1 from webhook_deliveries d where d.tenant_id=e.tenant_id and d.endpoint_id=e.id)
  order by e.deleted_at limit 1000
);

-- name: CountOrphanWebhookJourneyParents :one
select count(*) from (
  select e.journey_id,e.parent_journey_event_id
  from webhook_events e where e.parent_journey_event_id is not null
  union all
  select i.journey_id,i.parent_journey_event_id
  from sync_lifecycle_intents i where i.parent_journey_event_id is not null
) child
where not exists (
  select 1 from observability_journey_events parent
  where parent.event_id=child.parent_journey_event_id and parent.journey_id=child.journey_id
);
