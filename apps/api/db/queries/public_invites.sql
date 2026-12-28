-- name: LockTenantSpaceForAdmission :one
-- Serialize admission and policy changes without blocking the previous API's
-- arrival-first INSERT, which needs a foreign-key KEY SHARE lock on this Space.
select * from spaces
where tenant_id = sqlc.arg(tenant_id) and id = sqlc.arg(id)
for no key update;

-- name: GetSpacePublicInvite :one
select tenant_id, space_id, handle, invite_code, invite_words, generation, state_epoch, enabled, public_role,
       admission_mode, created_at, updated_at, rotated_at, disabled_at, last_actor_id,
       last_rotation_request_key
from space_public_invites
where tenant_id = sqlc.arg(tenant_id) and space_id = sqlc.arg(space_id);

-- name: LockSpacePublicInvite :one
select tenant_id, space_id, handle, invite_code, invite_words, generation, state_epoch, enabled, public_role,
       admission_mode, created_at, updated_at, rotated_at, disabled_at, last_actor_id,
       last_rotation_request_key
from space_public_invites
where tenant_id = sqlc.arg(tenant_id) and space_id = sqlc.arg(space_id)
for update;

-- name: GetSpacePublicInviteByHandle :one
select tenant_id, space_id, handle, invite_code, invite_words, generation, state_epoch, enabled, public_role,
       admission_mode, created_at, updated_at, rotated_at, disabled_at, last_actor_id,
       last_rotation_request_key
from space_public_invites
where handle = sqlc.arg(handle);

-- name: GetSpacePublicInviteByCode :one
select tenant_id, space_id, handle, invite_code, invite_words, generation, state_epoch, enabled, public_role,
       admission_mode, created_at, updated_at, rotated_at, disabled_at, last_actor_id,
       last_rotation_request_key
from space_public_invites
where invite_code = sqlc.arg(invite_code) or invite_words = sqlc.arg(invite_code);

-- name: LockSpacePublicInviteByHandle :one
select tenant_id, space_id, handle, invite_code, invite_words, generation, state_epoch, enabled, public_role,
       admission_mode, created_at, updated_at, rotated_at, disabled_at, last_actor_id,
       last_rotation_request_key
from space_public_invites
where handle = sqlc.arg(handle)
for update;

-- name: CreateSpacePublicInvite :one
insert into space_public_invites (
    tenant_id, space_id, handle, generation, state_epoch, enabled, public_role,
    admission_mode, last_actor_id
)
values (
    sqlc.arg(tenant_id), sqlc.arg(space_id), sqlc.arg(handle),
    sqlc.arg(generation), sqlc.arg(state_epoch), true, 'collaborator',
    sqlc.arg(admission_mode), sqlc.narg(last_actor_id)
)
on conflict (tenant_id, space_id) do nothing
returning tenant_id, space_id, handle, invite_code, invite_words, generation, state_epoch, enabled, public_role,
          admission_mode, created_at, updated_at, rotated_at, disabled_at, last_actor_id,
          last_rotation_request_key;

-- name: UpdateSpacePublicInviteEnabled :one
update space_public_invites
set enabled = sqlc.arg(enabled),
    state_epoch = case when enabled is distinct from sqlc.arg(enabled)::boolean then state_epoch + 1 else state_epoch end,
    disabled_at = case
        when enabled is not distinct from sqlc.arg(enabled)::boolean then disabled_at
        when sqlc.arg(enabled)::boolean then null
        else now()
    end,
    updated_at = case when enabled is not distinct from sqlc.arg(enabled)::boolean then updated_at else now() end,
    last_actor_id = case when enabled is not distinct from sqlc.arg(enabled)::boolean then last_actor_id else sqlc.narg(last_actor_id) end
where tenant_id = sqlc.arg(tenant_id) and space_id = sqlc.arg(space_id)
returning tenant_id, space_id, handle, invite_code, invite_words, generation, state_epoch, enabled, public_role,
          admission_mode, created_at, updated_at, rotated_at, disabled_at, last_actor_id,
          last_rotation_request_key;

-- name: RotateSpacePublicInvite :one
update space_public_invites
set handle = sqlc.arg(handle),
    generation = generation + 1,
    state_epoch = state_epoch + 1,
    enabled = true,
    rotated_at = now(),
    disabled_at = null,
    updated_at = now(),
    last_actor_id = sqlc.narg(last_actor_id),
    last_rotation_request_key = sqlc.narg(last_rotation_request_key)
where tenant_id = sqlc.arg(tenant_id) and space_id = sqlc.arg(space_id)
returning tenant_id, space_id, handle, invite_code, invite_words, generation, state_epoch, enabled, public_role,
          admission_mode, created_at, updated_at, rotated_at, disabled_at, last_actor_id,
          last_rotation_request_key;

-- name: CreateSpacePublicArrival :one
insert into space_public_arrivals (
    arrival_handle, tenant_id, space_id, invite_handle, invite_generation,
    invite_state_epoch, identity_mode, display_name, guest_credential_hash, account_id,
    credential_family, provider, provider_subject, idempotency_key, idempotency_fingerprint, state, expires_at
)
values (
    sqlc.arg(arrival_handle), sqlc.arg(tenant_id), sqlc.arg(space_id),
    sqlc.arg(invite_handle), sqlc.arg(invite_generation), sqlc.arg(invite_state_epoch),
    sqlc.arg(identity_mode), sqlc.arg(display_name), sqlc.narg(guest_credential_hash), sqlc.narg(account_id),
    sqlc.narg(credential_family), sqlc.narg(provider), sqlc.narg(provider_subject),
    sqlc.arg(idempotency_key), sqlc.arg(idempotency_fingerprint),
    sqlc.arg(state), sqlc.arg(expires_at)
)
on conflict (tenant_id, space_id, idempotency_key) do nothing
returning arrival_handle, tenant_id, space_id, invite_handle, invite_generation,
       invite_state_epoch, identity_mode, display_name, guest_credential_hash, account_id,
       credential_family, idempotency_key, idempotency_fingerprint, state,
       episode_id, participant_id, participant_generation, provider, provider_subject, expires_at,
       terminal_reason, created_at, updated_at, terminal_at;

-- name: GetSpacePublicArrival :one
select arrival_handle, tenant_id, space_id, invite_handle, invite_generation,
       invite_state_epoch, identity_mode, display_name, guest_credential_hash, account_id,
       credential_family, idempotency_key, idempotency_fingerprint, state,
       episode_id, participant_id, participant_generation, provider, provider_subject, expires_at,
       terminal_reason, created_at, updated_at, terminal_at
from space_public_arrivals
where arrival_handle = sqlc.arg(arrival_handle);

-- name: LockSpacePublicArrival :one
select arrival_handle, tenant_id, space_id, invite_handle, invite_generation,
       invite_state_epoch, identity_mode, display_name, guest_credential_hash, account_id,
       credential_family, idempotency_key, idempotency_fingerprint, state,
       episode_id, participant_id, participant_generation, provider, provider_subject, expires_at,
       terminal_reason, created_at, updated_at, terminal_at
from space_public_arrivals
where arrival_handle = sqlc.arg(arrival_handle)
for update;

-- name: GetSpacePublicArrivalByIdempotency :one
select arrival_handle, tenant_id, space_id, invite_handle, invite_generation,
       invite_state_epoch, identity_mode, display_name, guest_credential_hash, account_id,
       credential_family, idempotency_key, idempotency_fingerprint, state,
       episode_id, participant_id, participant_generation, provider, provider_subject, expires_at,
       terminal_reason, created_at, updated_at, terminal_at
from space_public_arrivals
where tenant_id = sqlc.arg(tenant_id)
  and space_id = sqlc.arg(space_id)
  and idempotency_key = sqlc.arg(idempotency_key);

-- name: LockSpacePublicArrivalByIdempotency :one
select arrival_handle, tenant_id, space_id, invite_handle, invite_generation,
       invite_state_epoch, identity_mode, display_name, guest_credential_hash, account_id,
       credential_family, idempotency_key, idempotency_fingerprint, state,
       episode_id, participant_id, participant_generation, provider, provider_subject, expires_at,
       terminal_reason, created_at, updated_at, terminal_at
from space_public_arrivals
where tenant_id = sqlc.arg(tenant_id)
  and space_id = sqlc.arg(space_id)
  and idempotency_key = sqlc.arg(idempotency_key)
for update;

-- name: GetSpacePublicArrivalForCredential :one
select arrival_handle, tenant_id, space_id, invite_handle, invite_generation,
       invite_state_epoch, identity_mode, display_name, guest_credential_hash, account_id,
       credential_family, idempotency_key, idempotency_fingerprint, state,
       episode_id, participant_id, participant_generation, provider, provider_subject, expires_at,
       terminal_reason, created_at, updated_at, terminal_at
from space_public_arrivals
where arrival_handle = sqlc.arg(arrival_handle)
  and guest_credential_hash = sqlc.arg(guest_credential_hash);

-- name: UpdateSpacePublicArrivalState :one
update space_public_arrivals
set state = sqlc.arg(state),
    terminal_reason = sqlc.narg(terminal_reason),
    episode_id = sqlc.narg(episode_id),
    participant_id = sqlc.narg(participant_id),
    participant_generation = sqlc.narg(participant_generation),
    provider = sqlc.narg(provider),
    provider_subject = sqlc.narg(provider_subject),
    terminal_at = case when sqlc.arg(state)::text in ('rejected', 'left', 'unavailable') then now() else terminal_at end,
    updated_at = now()
where tenant_id = sqlc.arg(tenant_id) and arrival_handle = sqlc.arg(arrival_handle)
returning arrival_handle, tenant_id, space_id, invite_handle, invite_generation,
       invite_state_epoch, identity_mode, display_name, guest_credential_hash, account_id,
       credential_family, idempotency_key, idempotency_fingerprint, state,
       episode_id, participant_id, participant_generation, provider, provider_subject, expires_at,
       terminal_reason, created_at, updated_at, terminal_at;

-- name: ListPendingSpacePublicAdmissionRequests :many

select sqlc.embed(public),
       (case when live.status = 'admitted' then 'approved'
             when live.status = 'denied' then 'denied'
             when live.status = 'expired' then 'expired'
             when live.admission_request_id is null and public.state = 'pending' and public.expires_at <= now() then 'expired'
             else public.state end)::text as effective_state,
       coalesce(live.status, '')::text as admission_status,
       live.decision_external_operation_id,
       coalesce(operation.operation_name, '')::text as decision_operation
from space_public_admission_requests public
left join sync_admission_requests live
  on live.tenant_id = public.tenant_id and live.space_id = public.space_id
  and live.admission_request_id = public.request_handle
left join sync_external_operations operation
  on operation.tenant_id = live.tenant_id and operation.episode_id = live.episode_id
  and operation.external_operation_id = live.decision_external_operation_id
where public.tenant_id = sqlc.arg(tenant_id) and public.space_id = sqlc.arg(space_id)
  and (not sqlc.arg(state_set)::boolean or public.state = 'pending')
  and (not sqlc.arg(state_set)::boolean or sqlc.arg(state)::text <> 'pending' or public.expires_at > now())
  and (not sqlc.arg(state_set)::boolean or (case when live.status = 'admitted' then 'approved'
             when live.status = 'denied' then 'denied'
             when live.status = 'expired' then 'expired'
             when live.admission_request_id is null and public.state = 'pending' and public.expires_at <= now() then 'expired'
             else public.state end)::text = sqlc.arg(state)::text)
order by public.requested_at, public.request_handle
limit sqlc.arg(page_size)::integer;

-- name: GetSpacePublicAdmissionRequest :one
select sqlc.embed(public),
       (case when live.status = 'admitted' then 'approved'
             when live.status = 'denied' then 'denied'
             when live.status = 'expired' then 'expired'
             when live.admission_request_id is null and public.state = 'pending' and public.expires_at <= now() then 'expired'
             else public.state end)::text as effective_state,
       coalesce(live.status, '')::text as admission_status,
       live.decision_external_operation_id,
       coalesce(operation.operation_name, '')::text as decision_operation
from space_public_admission_requests public
left join sync_admission_requests live
  on live.tenant_id = public.tenant_id and live.space_id = public.space_id
  and live.admission_request_id = public.request_handle
left join sync_external_operations operation
  on operation.tenant_id = live.tenant_id and operation.episode_id = live.episode_id
  and operation.external_operation_id = live.decision_external_operation_id
where public.tenant_id = sqlc.arg(tenant_id) and public.space_id = sqlc.arg(space_id)
  and public.request_handle = sqlc.arg(request_handle);

-- name: LockSpacePublicAdmissionRequest :one
select request_handle, arrival_handle, tenant_id, space_id, display_name, state,
       requested_at, expires_at, decided_at, decided_by, decision_request_key
from space_public_admission_requests
where tenant_id = sqlc.arg(tenant_id)
  and space_id = sqlc.arg(space_id)
  and request_handle = sqlc.arg(request_handle)
for update;

-- name: CreateSpacePublicAdmissionRequest :one
insert into space_public_admission_requests (
    request_handle, arrival_handle, tenant_id, space_id, display_name, state,
    requested_at, expires_at
)
values (
    sqlc.arg(request_handle), sqlc.arg(arrival_handle), sqlc.arg(tenant_id),
    sqlc.arg(space_id), sqlc.arg(display_name), 'pending', sqlc.arg(requested_at),
    sqlc.arg(expires_at)
)
on conflict (arrival_handle) do update
set arrival_handle = excluded.arrival_handle
returning request_handle, arrival_handle, tenant_id, space_id, display_name, state,
          requested_at, expires_at, decided_at, decided_by, decision_request_key;

-- name: UpdateSpacePublicAdmissionRequest :one
update space_public_admission_requests
set state = sqlc.arg(state), decided_at = now(), decided_by = sqlc.narg(decided_by),
    decision_request_key = sqlc.narg(decision_request_key)
where tenant_id = sqlc.arg(tenant_id)
  and space_id = sqlc.arg(space_id)
  and request_handle = sqlc.arg(request_handle)
returning request_handle, arrival_handle, tenant_id, space_id, display_name, state,
          requested_at, expires_at, decided_at, decided_by, decision_request_key;

-- name: RecordPublicAdmissionDecision :exec
update space_public_admission_requests
set decided_by = sqlc.narg(decided_by), decision_request_key = sqlc.narg(decision_request_key)
where tenant_id = sqlc.arg(tenant_id) and space_id = sqlc.arg(space_id)
  and request_handle = sqlc.arg(request_handle) and state = 'pending';

-- name: ListDueAutoSpaceLifecycles :many
with reclaim_expired_claims as (
    update auto_space_lifecycles
    set state = 'active', claim_expires_at = null, updated_at = now()
    where state = 'archiving'
      and claim_expires_at <= sqlc.arg(now_at)
    returning tenant_id, space_id
)
select lifecycle.tenant_id, lifecycle.space_id, lifecycle.deadline_at,
       lifecycle.creator_arrival_handle, lifecycle.state, lifecycle.claim_expires_at,
       lifecycle.next_retry_at,
       lifecycle.retry_count, lifecycle.last_error_family, lifecycle.archive_completed_at,
       lifecycle.journey_id, lifecycle.created_at, lifecycle.updated_at
from auto_space_lifecycles lifecycle
left join space_public_arrivals creator_arrival
  on creator_arrival.tenant_id = lifecycle.tenant_id
 and creator_arrival.space_id = lifecycle.space_id
 and creator_arrival.arrival_handle = lifecycle.creator_arrival_handle
-- Archived rows are kept forever, so find the open ones through their own small index first. A claim reclaimed above
-- still shows its old state here.
where (lifecycle.tenant_id, lifecycle.space_id) in (
      select open_lifecycle.tenant_id, open_lifecycle.space_id
      from auto_space_lifecycles open_lifecycle
      where open_lifecycle.state = 'active'
      union all
      select reclaimed.tenant_id, reclaimed.space_id from reclaim_expired_claims reclaimed
  )
  and (lifecycle.deadline_at <= sqlc.arg(now_at)
       or (
           creator_arrival.state in ('left', 'rejected', 'unavailable')
           and not exists (
               select 1
               from participants active_participant
               where active_participant.tenant_id = lifecycle.tenant_id
                 and active_participant.space_id = lifecycle.space_id
                 and active_participant.episode_id = creator_arrival.episode_id
                 and active_participant.status in ('joining', 'active', 'leaving')
           )
           -- The creator's departure waits the Episode's linger window after the
           -- last departure, so a quick Rejoin continues the same call.
           and greatest(
               creator_arrival.terminal_at,
               (
                   select max(p.left_at)
                   from participants p
                   where p.tenant_id = creator_arrival.tenant_id
                     and p.space_id = creator_arrival.space_id
                     and p.episode_id = creator_arrival.episode_id
                     and p.joined_at is not null
               )
           ) + make_interval(secs => coalesce((
               select (e.config_snapshot->>'linger_window_seconds')::integer
               from episodes e
               where e.tenant_id = creator_arrival.tenant_id
                 and e.space_id = creator_arrival.space_id
                 and e.id = creator_arrival.episode_id
           ), 0)) <= sqlc.arg(now_at)
       ))
  and (lifecycle.next_retry_at is null or lifecycle.next_retry_at <= sqlc.arg(now_at))
order by lifecycle.deadline_at, lifecycle.tenant_id, lifecycle.space_id
limit sqlc.arg(page_size)::integer;

-- name: GetAutoSpaceLifecycle :one
select tenant_id, space_id, deadline_at, creator_arrival_handle, state,
       claim_expires_at, next_retry_at, retry_count, last_error_family, archive_completed_at, journey_id,
       created_at, updated_at
from auto_space_lifecycles
where tenant_id = sqlc.arg(tenant_id) and space_id = sqlc.arg(space_id);

-- name: LockAutoSpaceLifecycle :one
select tenant_id, space_id, deadline_at, creator_arrival_handle, state,
       claim_expires_at, next_retry_at, retry_count, last_error_family, archive_completed_at, journey_id,
       created_at, updated_at
from auto_space_lifecycles
where tenant_id = sqlc.arg(tenant_id) and space_id = sqlc.arg(space_id)
for update;

-- name: CreateAutoSpaceLifecycle :one
insert into auto_space_lifecycles (
    tenant_id, space_id, deadline_at, creator_arrival_handle, state,
    next_retry_at, retry_count, last_error_family, archive_completed_at, journey_id
)
values (
    sqlc.arg(tenant_id), sqlc.arg(space_id), sqlc.arg(deadline_at),
    sqlc.narg(creator_arrival_handle), sqlc.arg(state), sqlc.narg(next_retry_at),
    sqlc.arg(retry_count), sqlc.narg(last_error_family), sqlc.narg(archive_completed_at), sqlc.narg(journey_id)
)
on conflict (tenant_id, space_id) do nothing
returning tenant_id, space_id, deadline_at, creator_arrival_handle, state,
       claim_expires_at, next_retry_at, retry_count, last_error_family, archive_completed_at, journey_id,
       created_at, updated_at;

-- name: MarkAutoSpaceLifecycleArchiving :one
update auto_space_lifecycles
set state = 'archiving', claim_expires_at = now() + interval '5 minutes', updated_at = now()
where tenant_id = sqlc.arg(tenant_id) and space_id = sqlc.arg(space_id)
  and state = 'active'
returning tenant_id, space_id, deadline_at, creator_arrival_handle, state,
          claim_expires_at, next_retry_at, retry_count, last_error_family, archive_completed_at, journey_id,
          created_at, updated_at;

-- name: MarkAutoSpaceLifecycleArchived :one
update auto_space_lifecycles
set state = 'archived', claim_expires_at = null, archive_completed_at = now(), next_retry_at = null,
    last_error_family = null, updated_at = now()
where tenant_id = sqlc.arg(tenant_id) and space_id = sqlc.arg(space_id)
returning tenant_id, space_id, deadline_at, creator_arrival_handle, state,
          claim_expires_at, next_retry_at, retry_count, last_error_family, archive_completed_at, journey_id,
          created_at, updated_at;

-- name: RetryAutoSpaceLifecycle :one
update auto_space_lifecycles
set state = 'active', claim_expires_at = null, next_retry_at = sqlc.arg(next_retry_at),
    retry_count = retry_count + 1, last_error_family = sqlc.narg(last_error_family),
    updated_at = now()
where tenant_id = sqlc.arg(tenant_id)
  and space_id = sqlc.arg(space_id)
  and state = 'archiving'
returning tenant_id, space_id, deadline_at, creator_arrival_handle, state,
          claim_expires_at, next_retry_at, retry_count, last_error_family, archive_completed_at, journey_id,
          created_at, updated_at;

-- name: GetSpacePublicAdmissionRequestForArrival :one
select sqlc.embed(public),
       (case when live.status = 'admitted' then 'approved'
             when live.status = 'denied' then 'denied'
             when live.status = 'expired' then 'expired'
             when live.admission_request_id is null and public.state = 'pending' and public.expires_at <= now() then 'expired'
             else public.state end)::text as effective_state,
       coalesce(live.status, '')::text as admission_status,
       live.decision_external_operation_id,
       coalesce(operation.operation_name, '')::text as decision_operation
from space_public_admission_requests public
left join sync_admission_requests live
  on live.tenant_id = public.tenant_id and live.space_id = public.space_id
  and live.admission_request_id = public.request_handle
left join sync_external_operations operation
  on operation.tenant_id = live.tenant_id and operation.episode_id = live.episode_id
  and operation.external_operation_id = live.decision_external_operation_id
where public.tenant_id = sqlc.arg(tenant_id) and public.space_id = sqlc.arg(space_id)
  and public.arrival_handle = sqlc.arg(arrival_handle);

-- name: LockPublicEpisodeAdmission :one
select live.*
from sync_admission_requests live
join space_public_admission_requests public
  on public.tenant_id = live.tenant_id and public.space_id = live.space_id
  and public.request_handle = live.admission_request_id
where public.tenant_id = sqlc.arg(tenant_id) and public.space_id = sqlc.arg(space_id)
  and public.request_handle = sqlc.arg(request_handle)
for update of live;

-- name: GetPublicEpisodeAdmission :one
select live.*
from sync_admission_requests live
join space_public_admission_requests public
  on public.tenant_id = live.tenant_id and public.space_id = live.space_id
  and public.request_handle = live.admission_request_id
where public.tenant_id = sqlc.arg(tenant_id) and public.space_id = sqlc.arg(space_id)
  and public.request_handle = sqlc.arg(request_handle);

-- name: GetPublicAdmissionBinding :one
select live.episode_id, live.participant_id, participants.generation
from sync_admission_requests live
join participants on participants.tenant_id = live.tenant_id and participants.space_id = live.space_id
  and participants.episode_id = live.episode_id and participants.id = live.participant_id
where live.tenant_id = sqlc.arg(tenant_id) and live.space_id = sqlc.arg(space_id)
  and live.admission_request_id = sqlc.arg(request_handle);
