-- name: LockRecordingCapturePlanHandle :exec
select pg_advisory_xact_lock(hashtextextended(sqlc.arg(plan_handle)::text, 2));

-- name: LockRecordingCapturePlanJob :exec
select id from recording_jobs where id = sqlc.arg(job_id) for update;

-- name: GetRecordingCapturePlanSource :one
select
    authority.envelope_bytes,
    authority.envelope_digest,
    authority.issued_at,
    jobs.id as job_id,
    jobs.tenant_id,
    reservations.space_id,
    jobs.episode_id,
    jobs.recording_id,
    authority.attempt_count,
    authority.fencing_generation,
    authority.capture_epoch,
    reservations.participant_count,
    reservations.input_bitrate_bps,
    reservations.ends_at,
    pipelines.state as pipeline_state,
    pipelines.stop_requested_at,
    control.control_revision as episode_control_revision,
    control.folded_state as episode_folded_state,
    coalesce(participant_snapshot.participants, '[]'::jsonb) as episode_participants,
    coalesce(observation.incarnation, 0)::bigint as provider_incarnation,
    coalesce(observation.sequence, 0)::bigint as provider_sequence,
    coalesce((
        select jsonb_agg(publication.value order by publication.ordinality)
        from jsonb_array_elements(coalesce(observation.publications, '[]'::jsonb)) with ordinality as publication(value, ordinality)
        where not exists (
            select 1 from recording_capture_retired_publications retired
            where retired.tenant_id = jobs.tenant_id
              and retired.episode_id = jobs.episode_id
              and retired.publication_id = publication.value->>'publication_id'
        )
        and not exists (
            select 1
            from sync_publication_fences fence
            where fence.tenant_id = jobs.tenant_id
              and fence.episode_id = jobs.episode_id
              and fence.participant_id::text = publication.value->>'participant_id'
              and fence.source = publication.value->>'source'
        )
        and not exists (
            select 1
            from sync_media_pauses pause
            where pause.tenant_id = jobs.tenant_id
              and pause.episode_id = jobs.episode_id
              and pause.participant_id::text = publication.value->>'participant_id'
              and pause.source = publication.value->>'source'
              and pause.publication_id = publication.value->>'publication_id'
        )
    ), '[]'::jsonb)::jsonb as provider_publications
from recording_job_attempt_authorities authority
join recording_jobs jobs on jobs.id = authority.job_id
join recording_pipelines pipelines on pipelines.recording_id = jobs.recording_id
join recording_reservations reservations on reservations.id = pipelines.reservation_id
join sync_episode_control control
  on control.tenant_id = jobs.tenant_id
 and control.space_id = reservations.space_id
 and control.episode_id = jobs.episode_id
left join lateral (
    select incarnation, sequence, publications
    from provider_operation_observations
    where tenant_id = jobs.tenant_id
      and episode_id = jobs.episode_id
    order by incarnation desc, sequence desc
    limit 1
) observation on true
left join lateral (
    select jsonb_agg(
        jsonb_build_object(
            'participant_id', id,
            'generation', generation,
            'status', status
        )
        order by id
    ) as participants
    from participants
    where tenant_id = jobs.tenant_id
      and space_id = reservations.space_id
      and episode_id = jobs.episode_id
      and status in ('active', 'leaving')
) participant_snapshot on true
where authority.job_id = sqlc.arg(job_id)
  and authority.attempt_count = sqlc.arg(attempt_count)
  and authority.fencing_generation = sqlc.arg(fencing_generation)
  and authority.capture_epoch = sqlc.arg(capture_epoch)
  and authority.envelope_digest = sqlc.arg(envelope_digest)
  and authority.lease_token = sqlc.arg(lease_token)
  and authority.lease_owner = sqlc.arg(lease_owner)
  and jobs.kind = 'capture'
  and jobs.state = 'leased'
  and jobs.lease_token = sqlc.arg(lease_token)
  and jobs.lease_owner = sqlc.arg(lease_owner)
  and jobs.lease_expires_at > clock_timestamp();

-- name: GetLatestRecordingCapturePlan :one
select plan_handle, revision, job_id, attempt_count, fencing_generation,
    capture_epoch, envelope_digest, tenant_id, space_id, episode_id,
    recording_id, episode_control_revision, provider_incarnation,
    provider_sequence, plan_schema_version, plan_bytes, plan_fingerprint,
    effective_deadline_at, created_at
from recording_capture_plans
where plan_handle = sqlc.arg(plan_handle)
order by revision desc
limit 1;

-- name: GetRecordingCapturePlanForCommand :one
select plan_handle, revision, job_id, attempt_count, fencing_generation,
    capture_epoch, envelope_digest, tenant_id, space_id, episode_id,
    recording_id, episode_control_revision, provider_incarnation,
    provider_sequence, plan_schema_version, plan_bytes, plan_fingerprint,
    effective_deadline_at, created_at
from recording_capture_plans
where job_id = sqlc.arg(job_id)
  and attempt_count = sqlc.arg(attempt_count)
  and fencing_generation = sqlc.arg(fencing_generation)
  and capture_epoch = sqlc.arg(capture_epoch)
  and revision = sqlc.arg(revision)
  and envelope_digest = sqlc.arg(envelope_digest);

-- name: RetireRecordingCapturePublication :execrows
insert into recording_capture_retired_publications (tenant_id, episode_id, publication_id)
values (sqlc.arg(tenant_id), sqlc.arg(episode_id), sqlc.arg(publication_id))
on conflict do nothing;

-- name: GetRecordingCapturePlanEntries :many
-- Who a person is and when they were last seen decide who keeps a place. Read only for a class with more entries than a
-- plan holds, because the plan source is the recorder's most frequent read.
select entry.id,
    coalesce(entry.account_id, entry.identity_id) as identity,
    lease.expires_at as last_seen,
    -- A lease lasts 120 seconds. Sync closes a socket that did not renew for 90, or sent nothing for 100.
    (entry.status not in ('joining', 'active') or coalesce(lease.expires_at < clock_timestamp() + interval '20 seconds', false))::boolean as gone,
    coalesce(recording.metadata->'participants_left_out' @> to_jsonb(entry.id::text), false)::boolean as noted
from recordings recording
join participants entry
  on entry.tenant_id = recording.tenant_id
 and entry.space_id = recording.space_id
 and entry.episode_id = recording.episode_id
left join participant_presence_leases lease
  on lease.tenant_id = entry.tenant_id
 and lease.space_id = entry.space_id
 and lease.episode_id = entry.episode_id
 and lease.participant_id = entry.id
 and lease.generation = entry.generation
where recording.id = sqlc.arg(recording_id)
  and entry.id = any(sqlc.arg(participant_ids)::uuid[]);

-- name: NoteRecordingParticipantsLeftOut :exec
-- Adds to the list. It never waits for the row: whoever stays out is noted again at the recorder's next read.
update recordings
set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('participants_left_out', (
        select jsonb_agg(listed.id order by listed.id)
        from (
            select jsonb_array_elements_text(coalesce(metadata->'participants_left_out', '[]'::jsonb)) as id
            union
            select unnest(sqlc.arg(participant_ids)::text[])
        ) listed
    )),
    updated_at = now()
where id = (
    select recording.id from recordings recording
    where recording.id = sqlc.arg(recording_id) and recording.status <> 'deleted'
    for no key update skip locked
);

-- name: InsertRecordingCapturePlan :one
insert into recording_capture_plans (
    plan_handle, revision, job_id, attempt_count, fencing_generation,
    capture_epoch, envelope_digest, tenant_id, space_id, episode_id,
    recording_id, episode_control_revision, provider_incarnation,
    provider_sequence, plan_schema_version, plan_bytes, plan_fingerprint,
    effective_deadline_at
)
values (
    sqlc.arg(plan_handle), sqlc.arg(revision), sqlc.arg(job_id),
    sqlc.arg(attempt_count), sqlc.arg(fencing_generation),
    sqlc.arg(capture_epoch), sqlc.arg(envelope_digest), sqlc.arg(tenant_id),
    sqlc.arg(space_id), sqlc.arg(episode_id), sqlc.arg(recording_id),
    sqlc.arg(episode_control_revision), sqlc.arg(provider_incarnation),
    sqlc.arg(provider_sequence), sqlc.arg(plan_schema_version),
    sqlc.arg(plan_bytes), sqlc.arg(plan_fingerprint),
    sqlc.arg(effective_deadline_at)
)
returning plan_handle, revision, job_id, attempt_count, fencing_generation,
    capture_epoch, envelope_digest, tenant_id, space_id, episode_id,
    recording_id, episode_control_revision, provider_incarnation,
    provider_sequence, plan_schema_version, plan_bytes, plan_fingerprint,
    effective_deadline_at, created_at;

-- name: ListRecordingCaptureTrackEndings :many
-- How long ago each track of the held plan stopped being allowed, on this database's clock. The earliest record that
-- explains the removal wins, and a track without one is left out.
select ending.publication_id,
    ceil(extract(epoch from clock_timestamp() - ending.ended_at) * 1000000)::bigint as ended_microseconds_ago
from (
    select (held.value->>'publication_id')::text as publication_id,
        least(
            (select pause.created_at from sync_media_pauses pause
             where pause.tenant_id = sqlc.arg(tenant_id) and pause.episode_id = sqlc.arg(episode_id)
               and pause.participant_id = (held.value->>'participant_id')::uuid
               and pause.source = held.value->>'source'
               and pause.publication_id = held.value->>'publication_id'),
            (select fence.created_at from sync_publication_fences fence
             where fence.tenant_id = sqlc.arg(tenant_id) and fence.episode_id = sqlc.arg(episode_id)
               and fence.participant_id = (held.value->>'participant_id')::uuid
               and fence.source = held.value->>'source'),
            (select retired.created_at from recording_capture_retired_publications retired
             where retired.tenant_id = sqlc.arg(tenant_id) and retired.episode_id = sqlc.arg(episode_id)
               and retired.publication_id = held.value->>'publication_id'),
            -- The end of the call marks everyone as left at a time of its own; the recording's stop below is the one that counts.
            (select participant.left_at from participants participant
             where participant.tenant_id = sqlc.arg(tenant_id) and participant.episode_id = sqlc.arg(episode_id)
               and participant.id = (held.value->>'participant_id')::uuid
               and participant.status = 'left' and participant.last_left_reason is distinct from 'episode_ended'),
            -- The first report after the last one that had the track on. A track can go off and on again between two reads
            -- of the plan, and that earlier time is not when it ended.
            (select report.created_at
             from (
                 select observation.incarnation, observation.sequence from provider_operation_observations observation
                 where observation.tenant_id = sqlc.arg(tenant_id) and observation.episode_id = sqlc.arg(episode_id)
                   and (observation.incarnation, observation.sequence) >= (sqlc.arg(provider_incarnation)::bigint, sqlc.arg(provider_sequence)::bigint)
                   and exists (
                       select 1 from jsonb_array_elements(observation.publications) as publication(value)
                       where publication.value->>'publication_id' = held.value->>'publication_id'
                         and (publication.value->>'enabled')::boolean
                   )
                 order by observation.incarnation desc, observation.sequence desc
                 limit 1
             ) last_on
             join provider_operation_observations report
               on report.tenant_id = sqlc.arg(tenant_id) and report.episode_id = sqlc.arg(episode_id)
              and (report.incarnation, report.sequence) > (last_on.incarnation, last_on.sequence)
             order by report.incarnation, report.sequence
             limit 1),
            (select least(pipeline.stop_requested_at, reservation.ends_at) from recording_pipelines pipeline
             join recording_reservations reservation on reservation.id = pipeline.reservation_id
             where pipeline.recording_id = sqlc.arg(recording_id) and sqlc.arg(stopped)::boolean)
        ) as ended_at
    from jsonb_array_elements(sqlc.arg(held)::jsonb) as held(value)
) ending
where ending.ended_at is not null;
