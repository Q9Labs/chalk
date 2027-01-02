-- name: ReserveEpisodeCreateRequest :one
insert into episode_create_requests (
    tenant_id,
    space_id,
    request_key,
    request_fingerprint,
    episode_id
) values (
    sqlc.arg(tenant_id),
    sqlc.arg(space_id),
    sqlc.arg(request_key),
    sqlc.arg(request_fingerprint),
    sqlc.arg(episode_id)
)
on conflict (tenant_id, space_id, request_key) do nothing
returning *;

-- name: GetEpisodeCreateRequest :one
select *
from episode_create_requests
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and request_key = sqlc.arg(request_key);

-- name: CreateLifecycleEpisode :one
insert into episodes (
    id,
    status,
    metadata,
    space_id,
    tenant_id,
    created_by_user_id,
    started_at,
    deadline_at,
    config_snapshot
) select
    sqlc.arg(id),
    'active',
    sqlc.narg(metadata),
    spaces.id,
    spaces.tenant_id,
    sqlc.narg(created_by_user_id),
    coalesce(sqlc.narg(started_at)::timestamptz, now()),
    sqlc.arg(deadline_at),
    jsonb_build_object(
        'roles', coalesce((
            select jsonb_object_agg(role.name, to_jsonb(role.capabilities))
            from space_roles role
            where role.tenant_id = spaces.tenant_id and role.space_id = spaces.id
        ), '{}'::jsonb),
        'admission_policy', spaces.admission_policy,
        'default_episode_duration_seconds', spaces.default_episode_duration_seconds,
        'maximum_episode_duration_seconds', spaces.maximum_episode_duration_seconds,
        'linger_window_seconds', spaces.linger_window_seconds,
        'artifact_policy', sqlc.arg(artifact_policy)::jsonb,
        'focus', spaces.focus,
        'media_plane_binding', sqlc.arg(media_plane_binding)::jsonb
    )
from spaces
where
    spaces.tenant_id = sqlc.arg(tenant_id)
    and spaces.id = sqlc.arg(space_id)
    and spaces.archived_at is null
for update
returning *;

-- name: LockTenantSpaceForUpdate :one
select *
from spaces
where
    tenant_id = sqlc.arg(tenant_id)
    and id = sqlc.arg(id)
for update;

-- name: CreateSyncEpisodeControl :one
insert into sync_episode_control (
    tenant_id,
    space_id,
    episode_id,
    control_revision,
    folded_state,
    state_schema_version,
    state_digest,
    snapshot_bytes,
    snapshot_reserved_bytes,
    participant_event_count,
    participant_event_bytes,
    lifecycle_event_count,
    lifecycle_event_bytes,
    lifecycle_reserved_events,
    lifecycle_reserved_bytes,
    lifecycle_intent_count,
    lifecycle_intent_bytes,
    lifecycle_reserved_intents,
    lifecycle_reserved_intent_bytes,
    receipt_count,
    receipt_bytes
) values (
    sqlc.arg(tenant_id),
    sqlc.arg(space_id),
    sqlc.arg(episode_id),
    0,
    sqlc.arg(folded_state),
    sqlc.arg(state_schema_version),
    sqlc.arg(state_digest),
    sqlc.arg(snapshot_bytes),
    0,
    0,
    0,
    0,
    0,
    1,
    16384,
    0,
    0,
    1,
    16384,
    0,
    0
)
returning *;

-- name: LockSyncEpisodeControlForUpdate :one
select *
from sync_episode_control
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
for update;

-- name: LockLifecycleEpisodeForUpdate :one
select *
from episodes
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and id = sqlc.arg(episode_id)
for update;

-- name: LockLifecycleIntentForRequestForUpdate :one
select *
from sync_lifecycle_intents
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and intent_name = sqlc.arg(intent_name)
    and request_key = sqlc.arg(request_key)
for update;

-- name: LockLifecycleIntentForParticipantTransitionForUpdate :one
select *
from sync_lifecycle_intents
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and intent_name = sqlc.arg(intent_name)
    and participant_id = sqlc.arg(participant_id)
    and participant_generation = sqlc.arg(participant_generation)
for update;

-- name: LockEpisodeEndLifecycleIntentForUpdate :one
select *
from sync_lifecycle_intents
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and intent_name = 'episode_ended'
for update;

-- name: LockLifecycleParticipantForUpdate :one
select *
from participants
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and id = sqlc.arg(participant_id)
for update;

-- name: GetSyncTokenSubject :one
select
    participants.tenant_id,
    participants.space_id,
    participants.episode_id,
    episodes.started_at,
    participants.id as participant_id,
    participants.generation,
    participants.name,
    participants.role,
    participants.capabilities,
    participants.subscribe_changes,
    sync_lifecycle_intents.lifecycle_intent_id as admission_lifecycle_intent_id,
    coalesce(identities.kind = 'agent', false)::boolean as agent
from participants
join episodes on
    episodes.tenant_id = participants.tenant_id
    and episodes.space_id = participants.space_id
    and episodes.id = participants.episode_id
left join identities on
    identities.tenant_id = participants.tenant_id
    and identities.id = participants.identity_id
join sync_lifecycle_intents on
    sync_lifecycle_intents.tenant_id = participants.tenant_id
    and sync_lifecycle_intents.space_id = participants.space_id
    and sync_lifecycle_intents.episode_id = participants.episode_id
    and sync_lifecycle_intents.participant_id = participants.id
    and sync_lifecycle_intents.participant_generation = participants.generation
    and sync_lifecycle_intents.intent_name = 'participant_joined'
left join sync_admission_requests on
    sync_admission_requests.tenant_id = participants.tenant_id
    and sync_admission_requests.space_id = participants.space_id
    and sync_admission_requests.episode_id = participants.episode_id
    and sync_admission_requests.participant_id = participants.id
where
    participants.tenant_id = sqlc.arg(tenant_id)
    and participants.space_id = sqlc.arg(space_id)
    and participants.episode_id = sqlc.arg(episode_id)
    and participants.id = sqlc.arg(participant_id)
    and episodes.status = 'active'
    and (
        (participants.status = 'active' and sync_lifecycle_intents.status = 'applied'
            and sync_lifecycle_intents.applied_event_id is not null)
        or (participants.status = 'joining' and sync_lifecycle_intents.status = 'pending'
            and exists (select 1 from participant_join_seats seat
                where seat.participant_id = participants.id and seat.generation = participants.generation
                  and seat.state = 'pending' and seat.expires_at > now()))
    )
    and (
        sync_admission_requests.admission_request_id is null
        or sync_admission_requests.status = 'admitted'
    )
order by sync_lifecycle_intents.created_at desc
limit 1;

-- name: ReserveParticipantAdmission :one
update sync_episode_control
set
    snapshot_reserved_bytes = snapshot_reserved_bytes + sqlc.arg(snapshot_reservation_bytes),
    lifecycle_reserved_events = lifecycle_reserved_events + 2,
    lifecycle_reserved_bytes = lifecycle_reserved_bytes + 2 * sqlc.arg(reservation_bytes)::bigint,
    lifecycle_intent_count = lifecycle_intent_count + 1,
    lifecycle_intent_bytes = lifecycle_intent_bytes + sqlc.arg(intent_payload_bytes),
    lifecycle_reserved_intents = lifecycle_reserved_intents + 1,
    lifecycle_reserved_intent_bytes = lifecycle_reserved_intent_bytes + sqlc.arg(reservation_bytes)::bigint,
    updated_at = now()
where
    sync_episode_control.tenant_id = sqlc.arg(tenant_id)
    and sync_episode_control.space_id = sqlc.arg(space_id)
    and sync_episode_control.episode_id = sqlc.arg(episode_id)
    and sync_episode_control.snapshot_bytes + sync_episode_control.snapshot_reserved_bytes + sqlc.arg(snapshot_reservation_bytes) <= 1048576
    and sync_episode_control.lifecycle_event_count + sync_episode_control.lifecycle_reserved_events + 2 <= 2048
    and sync_episode_control.lifecycle_event_bytes + sync_episode_control.lifecycle_reserved_bytes + 2 * sqlc.arg(reservation_bytes)::bigint <= 33554432
    and sync_episode_control.lifecycle_intent_count + sync_episode_control.lifecycle_reserved_intents + 2 <= 2048
    and sync_episode_control.lifecycle_intent_bytes + sync_episode_control.lifecycle_reserved_intent_bytes + sqlc.arg(intent_payload_bytes) + sqlc.arg(reservation_bytes)::bigint <= 33554432
    and (
        select count(*)
        from participants
        where
            participants.tenant_id = sync_episode_control.tenant_id
            and participants.space_id = sync_episode_control.space_id
            and participants.episode_id = sync_episode_control.episode_id
            and participants.status in ('joining', 'active', 'leaving')
    ) < sqlc.arg(max_active_participants)::bigint
returning *;

-- name: ReserveKnockAdmission :one
update sync_episode_control
set
    snapshot_reserved_bytes = snapshot_reserved_bytes + sqlc.arg(snapshot_reservation_bytes),
    lifecycle_reserved_events = lifecycle_reserved_events + 3,
    lifecycle_reserved_bytes = lifecycle_reserved_bytes + 3 * sqlc.arg(reservation_bytes)::bigint,
    lifecycle_intent_count = lifecycle_intent_count + 2,
    lifecycle_intent_bytes = lifecycle_intent_bytes + sqlc.arg(requested_payload_bytes) + sqlc.arg(join_payload_bytes),
    lifecycle_reserved_intents = lifecycle_reserved_intents + 1,
    lifecycle_reserved_intent_bytes = lifecycle_reserved_intent_bytes + sqlc.arg(reservation_bytes)::bigint,
    updated_at = now()
where
    sync_episode_control.tenant_id = sqlc.arg(tenant_id)
    and sync_episode_control.space_id = sqlc.arg(space_id)
    and sync_episode_control.episode_id = sqlc.arg(episode_id)
    and sync_episode_control.snapshot_bytes + sync_episode_control.snapshot_reserved_bytes + sqlc.arg(snapshot_reservation_bytes) <= 1048576
    and sync_episode_control.lifecycle_event_count + sync_episode_control.lifecycle_reserved_events + 3 <= 2048
    and sync_episode_control.lifecycle_event_bytes + sync_episode_control.lifecycle_reserved_bytes + 3 * sqlc.arg(reservation_bytes)::bigint <= 33554432
    and sync_episode_control.lifecycle_intent_count + sync_episode_control.lifecycle_reserved_intents + 3 <= 2048
    and sync_episode_control.lifecycle_intent_bytes + sync_episode_control.lifecycle_reserved_intent_bytes + sqlc.arg(requested_payload_bytes) + sqlc.arg(join_payload_bytes) + sqlc.arg(reservation_bytes)::bigint <= 33554432
    and (
        select count(*)
        from participants
        where
            participants.tenant_id = sync_episode_control.tenant_id
            and participants.space_id = sync_episode_control.space_id
            and participants.episode_id = sync_episode_control.episode_id
            and participants.status in ('joining', 'active', 'leaving')
    ) < sqlc.arg(max_active_participants)::bigint
returning *;

-- name: CreateAdmissionRequest :one
insert into sync_admission_requests (
    tenant_id,
    space_id,
    episode_id,
    admission_request_id,
    request_key,
    request_fingerprint,
    participant_id,
    display_name,
    role,
    expires_at
) values (
    sqlc.arg(tenant_id),
    sqlc.arg(space_id),
    sqlc.arg(episode_id),
    sqlc.arg(admission_request_id),
    sqlc.arg(request_key),
    sqlc.arg(request_fingerprint),
    sqlc.arg(participant_id),
    sqlc.arg(display_name),
    sqlc.arg(role),
    sqlc.arg(expires_at)
)
returning *;

-- name: LockAdmissionRequestForParticipant :one
select *
from sync_admission_requests
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and participant_id = sqlc.arg(participant_id)
for update;

-- name: LockTenantExternalOperationForRequest :one
select *
from sync_external_operations
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and operation_name = sqlc.arg(operation_name)
    and request_key = sqlc.arg(request_key)
for update;

-- name: CreateTenantExternalOperation :one
insert into sync_external_operations (
    tenant_id,
    space_id,
    episode_id,
    external_operation_id,
    request_key,
    request_fingerprint,
    operation_name,
    target_participant_id,
    target_participant_generation,
    recording_id,
    deadline_generation,
    journey_id,
    parent_journey_event_id,
    producing_trace_id,
    producing_span_id,
    payload,
    fence_active,
    control_revision
) values (
    sqlc.arg(tenant_id),
    sqlc.arg(space_id),
    sqlc.arg(episode_id),
    sqlc.arg(external_operation_id),
    sqlc.arg(request_key),
    sqlc.arg(request_fingerprint),
    sqlc.arg(operation_name),
    sqlc.narg(target_participant_id),
    sqlc.narg(target_participant_generation),
    sqlc.narg(recording_id),
    sqlc.narg(deadline_generation),
    sqlc.narg(journey_id),
    sqlc.narg(parent_journey_event_id),
    sqlc.narg(producing_trace_id),
    sqlc.narg(producing_span_id),
    sqlc.arg(payload),
    sqlc.arg(fence_active),
    nextval('sync_source_control_revisions')
)
returning *;

-- name: LockPendingDeadlineOperation :one
select *
from sync_external_operations
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and operation_name = 'tenant_set_deadline'
    and status = 'pending'
order by created_at, external_operation_id
limit 1
for update;

-- name: LockActiveRecordingForTenantEnd :one
select recording_id
from sync_recordings
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and status in ('starting', 'recording', 'stopping')
for update;

-- name: LockActiveParticipantsForTenantEnd :many
select participants.id, participants.generation
from participants
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and status in ('active', 'leaving')
order by participants.id
for update;

-- name: CreateTenantEndPublicationFence :one
insert into sync_publication_fences (
    tenant_id,
    space_id,
    episode_id,
    participant_id,
    participant_generation,
    source,
    external_operation_id,
    expires_at
) values (
    sqlc.arg(tenant_id),
    sqlc.arg(space_id),
    sqlc.arg(episode_id),
    sqlc.arg(participant_id),
    sqlc.arg(participant_generation),
    sqlc.arg(source),
    sqlc.arg(external_operation_id),
    now() + interval '5 minutes'
)
on conflict (tenant_id, episode_id, participant_id, source) do update
set
    space_id = excluded.space_id,
    participant_generation = excluded.participant_generation,
    external_operation_id = excluded.external_operation_id,
    expires_at = excluded.expires_at,
    created_at = now()
where sync_publication_fences.expires_at <= now()
returning external_operation_id;

-- name: MarkTenantExternalEpisodeEnding :one
update episodes
set status = 'ending', updated_at = now()
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and id = sqlc.arg(episode_id)
    and status = 'active'
returning *;

-- name: FailPendingTenantControlOperationsForEnd :execrows
update sync_external_operations
set
    status = 'failed',
    fence_active = false,
    last_error_code = 'episode_ended',
    completed_at = now()
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and operation_name in ('tenant_assign_roles', 'tenant_set_deadline')
    and status = 'pending';

-- name: LockDeadlineEpisodeForUpdate :one
select *
from episodes
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and id = sqlc.arg(episode_id)
for update;

-- name: AnyActiveEpisode :one
select exists (select 1 from episodes where status = 'active');

-- name: ClaimDueEpisodeDeadlines :many
select
    episodes.tenant_id,
    episodes.space_id,
    episodes.id as episode_id,
    episodes.deadline_at,
    episodes.deadline_generation,
    deadline_end.failed_attempts
from episodes episodes
join sync_episode_control control on
    control.tenant_id = episodes.tenant_id
    and control.space_id = episodes.space_id
    and control.episode_id = episodes.id
cross join lateral (
    -- A failed end must not block the Episode: each retry is a new operation
    -- keyed "maximum-duration-<generation>-retry-<n>", backed off 1, 2, 4 ... 60 minutes.
    select count(*) filter (where operations.status <> 'failed') as live_attempts,
        (count(*) filter (where operations.status = 'failed'))::integer as failed_attempts,
        max(operations.completed_at) filter (where operations.status = 'failed') as last_failed_at
    from sync_external_operations operations
    where
        operations.tenant_id = episodes.tenant_id
        and operations.space_id = episodes.space_id
        and operations.episode_id = episodes.id
        and operations.operation_name = 'maximum_episode_duration_expired'
        and operations.deadline_generation = episodes.deadline_generation
) deadline_end
where
    episodes.status = 'active'
    and episodes.deadline_at <= now()
    and deadline_end.live_attempts = 0
    and (deadline_end.failed_attempts = 0 or deadline_end.last_failed_at
        + make_interval(mins => least(power(2, least(deadline_end.failed_attempts - 1, 6))::integer, 60)) <= clock_timestamp())
    and episodes.id <> all(sqlc.arg(excluded_episode_ids)::uuid[])
order by episodes.deadline_at, episodes.id
for update of control skip locked
limit sqlc.arg(batch_size);

-- name: ReserveParticipantRemoval :one
update sync_episode_control
set
    lifecycle_intent_count = lifecycle_intent_count + 1,
    lifecycle_intent_bytes = lifecycle_intent_bytes + sqlc.arg(intent_payload_bytes),
    lifecycle_reserved_intents = lifecycle_reserved_intents - 1,
    lifecycle_reserved_intent_bytes = lifecycle_reserved_intent_bytes - sqlc.arg(reservation_bytes),
    updated_at = now()
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and lifecycle_reserved_intents >= 1
    and lifecycle_reserved_intent_bytes >= sqlc.arg(reservation_bytes)
    and lifecycle_intent_count + lifecycle_reserved_intents <= 2048
    and lifecycle_intent_bytes + lifecycle_reserved_intent_bytes + sqlc.arg(intent_payload_bytes) - sqlc.arg(reservation_bytes) <= 33554432
returning *;

-- name: ReserveEpisodeEnd :one
update sync_episode_control
set
    lifecycle_intent_count = lifecycle_intent_count + 1,
    lifecycle_intent_bytes = lifecycle_intent_bytes + sqlc.arg(intent_payload_bytes),
    lifecycle_reserved_intents = lifecycle_reserved_intents - 1,
    lifecycle_reserved_intent_bytes = lifecycle_reserved_intent_bytes - sqlc.arg(reservation_bytes),
    updated_at = now()
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and lifecycle_reserved_intents >= 1
    and lifecycle_reserved_intent_bytes >= sqlc.arg(reservation_bytes)
    and lifecycle_intent_count + lifecycle_reserved_intents <= 2048
    and lifecycle_intent_bytes + lifecycle_reserved_intent_bytes + sqlc.arg(intent_payload_bytes) - sqlc.arg(reservation_bytes) <= 33554432
returning *;

-- name: CreateLifecycleParticipant :one
insert into participants (
    id,
    name,
    description,
    metadata,
    capabilities,
    role,
    tenant_id,
    space_id,
    episode_id,
    identity_id,
    generation,
    status
) values (
    sqlc.arg(id),
    sqlc.narg(name),
    sqlc.narg(description),
    sqlc.narg(metadata),
    sqlc.arg(capabilities),
    sqlc.arg(role),
    sqlc.arg(tenant_id),
    sqlc.arg(space_id),
    sqlc.arg(episode_id),
    sqlc.narg(identity_id),
    1,
    'joining'
)
returning *;

-- name: CreateLifecycleIntent :one
insert into sync_lifecycle_intents (
    tenant_id,
    space_id,
    episode_id,
    lifecycle_intent_id,
    request_key,
    request_fingerprint,
    intent_name,
    participant_id,
    participant_generation,
    payload,
    status,
    journey_id,
    parent_journey_event_id,
    producing_trace_id,
    producing_span_id
) values (
    sqlc.arg(tenant_id),
    sqlc.arg(space_id),
    sqlc.arg(episode_id),
    sqlc.arg(lifecycle_intent_id),
    sqlc.arg(request_key),
    sqlc.arg(request_fingerprint),
    sqlc.arg(intent_name),
    sqlc.narg(participant_id),
    sqlc.narg(participant_generation),
    sqlc.arg(payload),
    'pending',
    sqlc.narg(journey_id),
    sqlc.narg(parent_journey_event_id),
    sqlc.narg(producing_trace_id),
    sqlc.narg(producing_span_id)
)
returning *;

-- name: CreateDeferredLifecycleIntent :one
insert into sync_lifecycle_intents (
    tenant_id,
    space_id,
    episode_id,
    lifecycle_intent_id,
    request_key,
    request_fingerprint,
    intent_name,
    participant_id,
    participant_generation,
    payload,
    status,
    next_attempt_at,
    journey_id,
    parent_journey_event_id,
    producing_trace_id,
    producing_span_id
) values (
    sqlc.arg(tenant_id),
    sqlc.arg(space_id),
    sqlc.arg(episode_id),
    sqlc.arg(lifecycle_intent_id),
    sqlc.arg(request_key),
    sqlc.arg(request_fingerprint),
    sqlc.arg(intent_name),
    sqlc.arg(participant_id),
    sqlc.arg(participant_generation),
    sqlc.arg(payload),
    'pending',
    'infinity'::timestamptz,
    sqlc.narg(journey_id),
    sqlc.narg(parent_journey_event_id),
    sqlc.narg(producing_trace_id),
    sqlc.narg(producing_span_id)
)
returning *;

-- name: MarkLifecycleParticipantLeaving :one
update participants
set
    status = 'leaving',
    updated_at = now()
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and id = sqlc.arg(participant_id)
    and generation = sqlc.arg(participant_generation)
    and status = 'active'
returning *;

-- name: MarkLifecycleEpisodeEnding :one
update episodes
set
    status = 'ending',
    updated_at = now()
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and id = sqlc.arg(episode_id)
    and status = 'active'
returning *;

-- name: ClaimEmptyEpisodeLingers :many
select episodes.tenant_id, episodes.space_id, episodes.id as episode_id
from episodes
join sync_episode_control control on control.tenant_id=episodes.tenant_id
    and control.space_id=episodes.space_id and control.episode_id=episodes.id
left join episode_presence_leases presence on presence.tenant_id=episodes.tenant_id
    and presence.space_id=episodes.space_id and presence.episode_id=episodes.id
cross join lateral (
    select max(p.left_at) as last_departure_at from participants p
    where p.tenant_id=episodes.tenant_id and p.space_id=episodes.space_id and p.episode_id=episodes.id
        and p.joined_at is not null
) departure
cross join lateral (
    select least(
        case when not exists (
            select 1 from participants p
            where p.tenant_id=episodes.tenant_id and p.space_id=episodes.space_id and p.episode_id=episodes.id
                and p.status in ('joining', 'active', 'leaving')
        ) then departure.last_departure_at end,
        case when sqlc.narg(presence_recover_after)::timestamptz is not null then greatest(
            sqlc.narg(presence_recover_after)::timestamptz,
            coalesce(presence.expires_at, episodes.created_at + interval '120 seconds')
        ) end
    ) as empty_since
) empty_window
cross join lateral (
    -- A failed end must not block the Episode: each retry is a new operation
    -- keyed "<base>-retry-<n>", backed off 1, 2, 4 ... 60 minutes.
    select count(*) filter (where o.status<>'failed') as live_attempts,
        (count(*) filter (where o.status='failed'))::integer as failed_attempts,
        max(o.completed_at) filter (where o.status='failed') as last_failed_at
    from sync_external_operations o
    where o.tenant_id=episodes.tenant_id and o.space_id=episodes.space_id and o.episode_id=episodes.id
        and o.operation_name='tenant_end_episode'
        and (o.request_key='empty-episode-linger-' || ((extract(epoch from empty_window.empty_since) * 1000000)::bigint)::text
            or o.request_key like 'empty-episode-linger-' || ((extract(epoch from empty_window.empty_since) * 1000000)::bigint)::text || '-retry-%')
) linger
where episodes.status='active' and empty_window.empty_since is not null
    -- A guest waiting in the lobby keeps an empty Episode open for the host, for at most 30 minutes of emptiness.
    and not exists (
        select 1 from sync_admission_requests waiting
        where waiting.tenant_id=episodes.tenant_id and waiting.space_id=episodes.space_id
            and waiting.episode_id=episodes.id and waiting.status='pending'
            and waiting.expires_at > clock_timestamp()
            and empty_window.empty_since + interval '30 minutes' > clock_timestamp()
    )
    and linger.live_attempts = 0
    and (linger.failed_attempts = 0 or linger.last_failed_at
        + make_interval(mins => least(power(2, least(linger.failed_attempts - 1, 6))::integer, 60)) <= clock_timestamp())
    and empty_window.empty_since + make_interval(secs => coalesce((episodes.config_snapshot->>'linger_window_seconds')::integer, 0)) <= clock_timestamp()
    and episodes.id <> all(sqlc.arg(excluded_episode_ids)::uuid[])
order by episodes.id
for update of control skip locked
limit sqlc.arg(batch_size);

-- name: EpisodeLingerStillDue :one
-- Recheck both empty signals after the Episode lock. Heartbeat renewal and
-- admission use that same lock, so an earlier reconnect cancels the old window.
select empty_window.empty_since::timestamptz as empty_since, coalesce(
    episodes.status='active'
    -- A guest waiting in the lobby keeps an empty Episode open for the host, for at most 30 minutes of emptiness.
    and not exists (
        select 1 from sync_admission_requests waiting
        where waiting.tenant_id=episodes.tenant_id and waiting.space_id=episodes.space_id
            and waiting.episode_id=episodes.id and waiting.status='pending'
            and waiting.expires_at > clock_timestamp()
            and empty_window.empty_since + interval '30 minutes' > clock_timestamp()
    )
    and linger.live_attempts = 0
    and (linger.failed_attempts = 0 or linger.last_failed_at
        + make_interval(mins => least(power(2, least(linger.failed_attempts - 1, 6))::integer, 60)) <= clock_timestamp())
    and empty_window.empty_since + make_interval(secs => coalesce((episodes.config_snapshot->>'linger_window_seconds')::integer, 0)) <= clock_timestamp(), false
)::boolean as due, linger.failed_attempts
from episodes
left join episode_presence_leases presence on presence.tenant_id=episodes.tenant_id
    and presence.space_id=episodes.space_id and presence.episode_id=episodes.id
cross join lateral (
    select max(p.left_at) as last_departure_at from participants p
    where p.tenant_id=episodes.tenant_id and p.space_id=episodes.space_id and p.episode_id=episodes.id
        and p.joined_at is not null
) departure
cross join lateral (
    select least(
        case when not exists (
            select 1 from participants p
            where p.tenant_id=episodes.tenant_id and p.space_id=episodes.space_id and p.episode_id=episodes.id
                and p.status in ('joining', 'active', 'leaving')
        ) then departure.last_departure_at end,
        case when sqlc.narg(presence_recover_after)::timestamptz is not null then greatest(
            sqlc.narg(presence_recover_after)::timestamptz,
            coalesce(presence.expires_at, episodes.created_at + interval '120 seconds')
        ) end
    ) as empty_since
) empty_window
cross join lateral (
    -- A failed end must not block the Episode: each retry is a new operation
    -- keyed "<base>-retry-<n>", backed off 1, 2, 4 ... 60 minutes.
    select count(*) filter (where o.status<>'failed') as live_attempts,
        (count(*) filter (where o.status='failed'))::integer as failed_attempts,
        max(o.completed_at) filter (where o.status='failed') as last_failed_at
    from sync_external_operations o
    where o.tenant_id=episodes.tenant_id and o.space_id=episodes.space_id and o.episode_id=episodes.id
        and o.operation_name='tenant_end_episode'
        and (o.request_key='empty-episode-linger-' || ((extract(epoch from empty_window.empty_since) * 1000000)::bigint)::text
            or o.request_key like 'empty-episode-linger-' || ((extract(epoch from empty_window.empty_since) * 1000000)::bigint)::text || '-retry-%')
) linger
where episodes.tenant_id=sqlc.arg(tenant_id) and episodes.space_id=sqlc.arg(space_id) and episodes.id=sqlc.arg(episode_id);
-- name: ListDueAdmissionRequests :many
-- Separate pending expiry from admitted cleanup. The lateral lookup starts
-- cleanup at current active seats, never at retained admitted-request history.
with candidates as materialized (
    select requests.* from sync_admission_requests requests
    left join space_public_admission_requests public
      on public.tenant_id = requests.tenant_id and public.space_id = requests.space_id
      and public.request_handle = requests.admission_request_id
    left join space_public_arrivals arrivals
      on arrivals.tenant_id = public.tenant_id and arrivals.arrival_handle = public.arrival_handle
    where requests.status = 'pending' and requests.decision_external_operation_id is null
      and sync_admission_expiry_due(requests.expires_at, arrivals.state, now())
    union all
    select request.* from participants participant
    cross join lateral (
        select requests.* from sync_admission_requests requests
        join space_public_admission_requests public
          on public.tenant_id = requests.tenant_id and public.space_id = requests.space_id
          and public.request_handle = requests.admission_request_id
        join space_public_arrivals arrivals
          on arrivals.tenant_id = public.tenant_id and arrivals.arrival_handle = public.arrival_handle
        where requests.tenant_id = participant.tenant_id
          and requests.episode_id = participant.episode_id
          and requests.participant_id = participant.id and requests.status = 'admitted'
          and ((arrivals.state = 'pending'
            and requests.expires_at <= now() and requests.completed_at <= now() - interval '1 minute')
            or arrivals.state in ('unavailable', 'rejected'))
        limit 1
    ) request
    where participant.status = 'active'
)
select requests.*, arrivals.arrival_handle as public_arrival_handle,
       intent.journey_id, intent.producing_trace_id, intent.producing_span_id
from candidates requests
left join sync_lifecycle_intents intent on intent.tenant_id = requests.tenant_id
  and intent.episode_id = requests.episode_id and intent.request_key = requests.request_key
  and intent.intent_name = 'admission_requested'
left join space_public_admission_requests public on public.tenant_id = requests.tenant_id
  and public.space_id = requests.space_id and public.request_handle = requests.admission_request_id
left join space_public_arrivals arrivals on arrivals.tenant_id = public.tenant_id
  and arrivals.arrival_handle = public.arrival_handle
join episodes on episodes.tenant_id = requests.tenant_id and episodes.space_id = requests.space_id
  and episodes.id = requests.episode_id
join participants on participants.tenant_id = requests.tenant_id and participants.episode_id = requests.episode_id
  and participants.id = requests.participant_id
where episodes.status = 'active'
order by requests.expires_at, requests.admission_request_id
limit sqlc.arg(page_size)::integer;

-- name: LockEpisodeAdmissionRequest :one
select * from sync_admission_requests
where tenant_id = sqlc.arg(tenant_id) and space_id = sqlc.arg(space_id)
  and episode_id = sqlc.arg(episode_id) and admission_request_id = sqlc.arg(admission_request_id)
for update;

-- name: ReserveEpisodeAdmissionDecision :execrows
update sync_admission_requests
set decision_external_operation_id = sqlc.arg(external_operation_id)
where tenant_id = sqlc.arg(tenant_id) and space_id = sqlc.arg(space_id)
  and episode_id = sqlc.arg(episode_id) and admission_request_id = sqlc.arg(admission_request_id)
  and status = 'pending' and decision_external_operation_id is null;


-- name: GetAdmissionDecisionOperationName :one
select operation_name from sync_external_operations
where tenant_id = sqlc.arg(tenant_id) and episode_id = sqlc.arg(episode_id)
  and external_operation_id = sqlc.arg(external_operation_id);

-- name: RequeueFailedAdmissionDecision :one
update sync_external_operations
set status = 'pending', completed_at = null, last_error_code = null,
    next_attempt_at = now(), attempt_count = 0
where tenant_id = sqlc.arg(tenant_id) and episode_id = sqlc.arg(episode_id)
  and external_operation_id = sqlc.arg(external_operation_id)
  and operation_name in ('admit_participant', 'deny_admission', 'admission_request_expired')
  and status = 'failed'
returning *;

-- name: ExpireUncollectedPublicArrival :exec
update space_public_arrivals
set state = 'unavailable', terminal_at = now(), updated_at = now(),
    terminal_reason = 'admission_not_collected'
where tenant_id = sqlc.arg(tenant_id) and arrival_handle = sqlc.arg(arrival_handle)
  and state = 'pending';

-- name: IsAdmissionRequestExpiryDue :one
select sync_admission_expiry_due(sqlc.arg(expires_at)::timestamptz, sqlc.narg(arrival_state)::text, now())::boolean as due;

-- name: ClaimExpiredParticipantPresence :many
-- Lock control before Episode/participant, as entry and heartbeat renewal do. The scan starts from
-- the active Episodes, which are few, and checks only their seats; starting from every control row
-- would walk every ended Episode too.
select control.tenant_id, control.space_id, control.episode_id
from episodes e
join sync_episode_control control on control.tenant_id=e.tenant_id and control.space_id=e.space_id
    and control.episode_id=e.id
where e.status='active'
    and sqlc.narg(presence_recover_after)::timestamptz <= clock_timestamp()
    and exists (
        select 1 from participants p
        left join participant_presence_leases lease on lease.tenant_id=p.tenant_id and lease.space_id=p.space_id
            and lease.episode_id=p.episode_id and lease.participant_id=p.id and lease.generation=p.generation
        where p.tenant_id=e.tenant_id and p.space_id=e.space_id and p.episode_id=e.id
            and coalesce(lease.expires_at, p.joined_at + interval '600 seconds') <= clock_timestamp()
            and p.status='active'
    )
    and control.episode_id <> all(sqlc.arg(excluded_episode_ids)::uuid[])
order by control.episode_id
for update of control skip locked
limit sqlc.arg(batch_size);

-- name: ExpiredParticipantPresence :many
select sqlc.embed(p), coalesce(seat.issued_entry_generation, 0)::bigint as entry_generation,
    (lease.expires_at is not null)::boolean as has_presence_lease,
    (extract(epoch from clock_timestamp() - coalesce(lease.expires_at - interval '120 seconds', p.joined_at)) * 1000)::bigint as presence_age_ms
from participants p
left join participant_join_seats seat on seat.tenant_id=p.tenant_id and seat.space_id=p.space_id
    and seat.episode_id=p.episode_id and seat.participant_id=p.id and seat.generation=p.generation
left join participant_presence_leases lease on lease.tenant_id=p.tenant_id and lease.space_id=p.space_id
    and lease.episode_id=p.episode_id and lease.participant_id=p.id and lease.generation=p.generation
where p.tenant_id=sqlc.arg(tenant_id) and p.space_id=sqlc.arg(space_id) and p.episode_id=sqlc.arg(episode_id)
    and p.status='active'
    and coalesce(lease.expires_at, p.joined_at + interval '600 seconds') <= clock_timestamp()
order by p.id
for update of p
limit sqlc.arg(batch_size);
