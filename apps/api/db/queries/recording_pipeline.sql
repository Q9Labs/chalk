-- name: LockRecordingCapacity :one
select id from recording_capacity where id = 1 for update;

-- name: CreateRecordingReservation :one
with existing as (
    select id, tenant_id, space_id, episode_id, recording_id, idempotency_key,
        policy_snapshot_version, participant_count, max_duration_seconds, input_bitrate_bps, state,
        starts_at, ends_at, updated_at, created_at, request_fingerprint
    from recording_reservations
    where recording_reservations.tenant_id = sqlc.arg(tenant_id)
      and recording_reservations.idempotency_key = sqlc.arg(idempotency_key)
), locked_capacity as (
    select reserved_episodes, reserved_participants, reserved_input_bitrate_bps
    from recording_capacity
    where id = 1
      and not exists (select 1 from existing)
    for update
), capacity_update as (
    update recording_capacity
    set reserved_episodes = recording_capacity.reserved_episodes + sqlc.arg(episode_count)::integer,
        reserved_participants = recording_capacity.reserved_participants + sqlc.arg(participant_count)::integer,
        reserved_input_bitrate_bps = recording_capacity.reserved_input_bitrate_bps + sqlc.arg(input_bitrate_bps)::bigint,
        updated_at = now()
    from locked_capacity
    where recording_capacity.id = 1
      and locked_capacity.reserved_episodes + sqlc.arg(episode_count)::integer <= sqlc.arg(recording_cap)::integer
      and locked_capacity.reserved_participants + sqlc.arg(participant_count)::integer <= sqlc.arg(participant_cap)::integer
      and locked_capacity.reserved_input_bitrate_bps + sqlc.arg(input_bitrate_bps)::bigint <= sqlc.arg(bitrate_cap_bps)::bigint
      and exists (
          select 1 from episodes
          where episodes.tenant_id = sqlc.arg(tenant_id)
            and episodes.space_id = sqlc.arg(space_id)
            and episodes.id = sqlc.arg(episode_id)
      )
      and (
          not exists (
              select 1 from recordings
              where recordings.id = sqlc.arg(recording_id)
          )
          or exists (
              select 1 from recordings
              where recordings.id = sqlc.arg(recording_id)
                and recordings.tenant_id = sqlc.arg(tenant_id)
                and recordings.space_id = sqlc.arg(space_id)
                and recordings.episode_id = sqlc.arg(episode_id)
                and recordings.status in ('pending', 'processing')
          )
      )
    returning recording_capacity.id
), materialized_recording as (
    insert into recordings (id, tenant_id, space_id, episode_id, status, storage_provider)
    select sqlc.arg(recording_id), sqlc.arg(tenant_id), sqlc.arg(space_id), sqlc.arg(episode_id), 'pending', 'r2'
    from capacity_update
    join episodes on episodes.tenant_id = sqlc.arg(tenant_id)
        and episodes.space_id = sqlc.arg(space_id)
        and episodes.id = sqlc.arg(episode_id)
    where not exists (select 1 from existing)
    on conflict (id) do update
    set updated_at = recordings.updated_at
    where recordings.tenant_id = excluded.tenant_id
      and recordings.space_id = excluded.space_id
      and recordings.episode_id = excluded.episode_id
      and recordings.status in ('pending', 'processing')
    returning id, tenant_id, space_id, episode_id
), recording as (
    select id, tenant_id, space_id, episode_id
    from materialized_recording
    union all
    select recordings.id, recordings.tenant_id, recordings.space_id, recordings.episode_id
    from recordings
    where recordings.id = sqlc.arg(recording_id)
      and recordings.tenant_id = sqlc.arg(tenant_id)
      and recordings.space_id = sqlc.arg(space_id)
      and recordings.episode_id = sqlc.arg(episode_id)
      and recordings.status in ('pending', 'processing')
      and not exists (select 1 from existing)
      and not exists (select 1 from materialized_recording)
), reservation as (
    insert into recording_reservations (
        id, tenant_id, space_id, episode_id, recording_id, idempotency_key, request_fingerprint,
        policy_snapshot_version, participant_count, max_duration_seconds, input_bitrate_bps, state,
        starts_at, ends_at
    )
    select
        sqlc.arg(id), recording.tenant_id, recording.space_id, recording.episode_id, recording.id,
        sqlc.arg(idempotency_key), sqlc.arg(request_fingerprint), sqlc.arg(policy_snapshot_version), sqlc.arg(participant_count), sqlc.arg(max_duration_seconds),
        sqlc.arg(input_bitrate_bps), 'reserved', sqlc.narg(starts_at), sqlc.arg(ends_at)
    from capacity_update join recording on true
    where not exists (select 1 from existing)
    returning id, tenant_id, space_id, episode_id, recording_id, idempotency_key,
        policy_snapshot_version, participant_count, max_duration_seconds, input_bitrate_bps, state,
        starts_at, ends_at, updated_at, created_at
), consumed_preparation as (
    update recording_preparations preparation
    set state = 'consumed', consumed_recording_id = reservation.recording_id,
        revision = preparation.revision + 1, updated_at = now()
    from reservation
    where preparation.tenant_id = reservation.tenant_id and preparation.space_id = reservation.space_id
      and preparation.state = 'scheduled' and reservation.starts_at is null
      and preparation.starts_at <= now() + interval '5 minutes'
      and preparation.starts_at > now() - interval '5 minutes'
    returning preparation.consumed_recording_id
), pipeline as (
    insert into recording_pipelines (recording_id, tenant_id, reservation_id, state)
    select recording_id, tenant_id, id, 'reserved'
    from reservation
), capture_job as (
    insert into recording_jobs (
        id, tenant_id, episode_id, recording_id, kind, idempotency_key,
        payload_schema_version, state, priority, available_at, attempt_limit
    )
    select
        sqlc.arg(capture_job_id), tenant_id, episode_id, recording_id, 'capture',
        'capture:' || recording_id::text, sqlc.arg(payload_schema_version), 'pending',
        sqlc.arg(priority), sqlc.arg(available_at), sqlc.arg(attempt_limit)
    from reservation
), replay as (
    select id, tenant_id, space_id, episode_id, recording_id, idempotency_key,
        policy_snapshot_version, participant_count, max_duration_seconds, input_bitrate_bps, state,
        starts_at, ends_at, updated_at, created_at
    from existing
    where request_fingerprint = sqlc.arg(request_fingerprint)
)
select reservation.id, reservation.tenant_id, reservation.space_id, reservation.episode_id,
    reservation.recording_id, reservation.idempotency_key, reservation.policy_snapshot_version, reservation.participant_count,
    reservation.max_duration_seconds, reservation.input_bitrate_bps, reservation.state,
    reservation.starts_at, reservation.ends_at, reservation.updated_at, reservation.created_at,
    exists (select 1 from consumed_preparation)::boolean as preparation_consumed
from reservation
union all
select replay.id, replay.tenant_id, replay.space_id, replay.episode_id,
    replay.recording_id, replay.idempotency_key, replay.policy_snapshot_version, replay.participant_count,
    replay.max_duration_seconds, replay.input_bitrate_bps, replay.state,
    replay.starts_at, replay.ends_at, replay.updated_at, replay.created_at,
    exists (select 1 from recording_preparations where consumed_recording_id = replay.recording_id)::boolean as preparation_consumed
from replay;

-- name: GetRecordingReservation :one
select
    id, tenant_id, space_id, episode_id, recording_id, idempotency_key,
    policy_snapshot_version, participant_count, max_duration_seconds, input_bitrate_bps, state,
    starts_at, ends_at, updated_at, created_at
from recording_reservations
where tenant_id = sqlc.arg(tenant_id) and id = sqlc.arg(id);

-- name: GetRecordingReservationByKey :one
select
    id, tenant_id, space_id, episode_id, recording_id, idempotency_key,
    policy_snapshot_version, participant_count, max_duration_seconds, input_bitrate_bps, state,
    starts_at, ends_at, updated_at, created_at
from recording_reservations
where tenant_id = sqlc.arg(tenant_id) and idempotency_key = sqlc.arg(idempotency_key)
  and request_fingerprint = sqlc.arg(request_fingerprint);

-- name: GetRecordingReservationFingerprint :one
select request_fingerprint
from recording_reservations
where tenant_id = sqlc.arg(tenant_id) and idempotency_key = sqlc.arg(idempotency_key);

-- name: ReleaseRecordingReservation :one
with locked as (
    select recording_reservations.id, recording_reservations.recording_id,
        recording_reservations.participant_count, recording_reservations.input_bitrate_bps
    from recording_reservations
    join recording_pipelines on recording_pipelines.recording_id = recording_reservations.recording_id
    where recording_reservations.tenant_id = sqlc.arg(tenant_id)
      and recording_reservations.id = sqlc.arg(id)
      and recording_reservations.state = 'reserved'
      and recording_pipelines.state = 'reserved'
      and exists (select 1 from recording_jobs
          where recording_jobs.recording_id = recording_reservations.recording_id
            and recording_jobs.kind = 'capture' and recording_jobs.state = 'pending')
    for update
), capacity_update as (
    update recording_capacity
    set reserved_episodes = reserved_episodes - 1,
        reserved_participants = reserved_participants - (select participant_count from locked),
        reserved_input_bitrate_bps = reserved_input_bitrate_bps - (select input_bitrate_bps from locked),
        updated_at = now()
    where id = 1 and exists (select 1 from locked)
), released as (
    update recording_reservations
    set state = sqlc.arg(state), updated_at = now()
    where id = (select id from locked)
    returning id, tenant_id, space_id, episode_id, recording_id, idempotency_key,
        policy_snapshot_version, participant_count, max_duration_seconds, input_bitrate_bps, state,
        starts_at, ends_at, updated_at, created_at
), cancelled_job as (
    update recording_jobs
    set state = 'cancelled', terminal_at = now(), updated_at = now()
    where recording_id = (select recording_id from locked)
      and kind = 'capture' and state = 'pending'
    returning recording_id
), deleted_pipeline as (
    update recording_pipelines
    set state = 'deleted', updated_at = now()
    where recording_id = (select recording_id from cancelled_job)
      and state = 'reserved'
    returning recording_id
)
select released.id, released.tenant_id, released.space_id, released.episode_id,
    released.recording_id, released.idempotency_key, released.policy_snapshot_version, released.participant_count,
    released.max_duration_seconds, released.input_bitrate_bps, released.state,
    released.starts_at, released.ends_at, released.updated_at, released.created_at
from released join deleted_pipeline on deleted_pipeline.recording_id = released.recording_id;

-- name: GetRecordingPipeline :one
select recording_id, tenant_id, reservation_id, capture_epoch, state, stop_operation_id, stop_requested_at,
    capture_completed_at, committed_at, updated_at, created_at
from recording_pipelines
where tenant_id = sqlc.arg(tenant_id) and recording_id = sqlc.arg(recording_id);

-- name: GetRecordingPipelineStopAuthority :one
select recording_pipelines.recording_id, recording_pipelines.tenant_id,
    recording_pipelines.reservation_id, recording_pipelines.capture_epoch, recording_pipelines.state,
    recording_pipelines.stop_operation_id, recording_pipelines.stop_requested_at,
    recording_pipelines.capture_completed_at, recording_pipelines.committed_at,
    recording_pipelines.updated_at, recording_pipelines.created_at
from recording_pipelines
join recordings on recordings.id = recording_pipelines.recording_id
where recording_pipelines.tenant_id = sqlc.arg(tenant_id)
  and recording_pipelines.recording_id = sqlc.arg(recording_id)
  and recordings.episode_id = sqlc.arg(episode_id);

-- name: RequestRecordingStop :one
update recording_pipelines
set stop_operation_id = coalesce(recording_pipelines.stop_operation_id, sqlc.arg(stop_operation_id)),
    stop_requested_at = coalesce(recording_pipelines.stop_requested_at, now()),
    updated_at = now()
where recording_pipelines.tenant_id = sqlc.arg(tenant_id)
  and recording_pipelines.recording_id = sqlc.arg(recording_id)
  and exists (
      select 1 from recordings
      where recordings.id = recording_pipelines.recording_id
        and recordings.tenant_id = sqlc.arg(tenant_id)
        and recordings.episode_id = sqlc.arg(episode_id)
  )
  and (
      recording_pipelines.stop_operation_id = sqlc.arg(stop_operation_id)
      or (
          recording_pipelines.stop_operation_id is not null
          and recording_pipelines.stop_requested_at is not null
          and exists (
              select 1 from sync_external_operations operation
              join recordings recording on recording.id = recording_pipelines.recording_id
              where operation.tenant_id = recording_pipelines.tenant_id
                and operation.space_id = recording.space_id
                and operation.episode_id = recording.episode_id
                and operation.recording_id = recording.id
                and operation.external_operation_id = sqlc.arg(stop_operation_id)
                and operation.operation_name in ('end_episode', 'tenant_end_episode', 'maximum_episode_duration_expired')
                and operation.status = 'pending'
          )
      )
      or (
          recording_pipelines.stop_operation_id is null
          and recording_pipelines.state in ('reserved', 'capture_leased', 'capturing_segmented', 'capture_complete', 'render_queued', 'rendering', 'verifying', 'retryable_failure', 'committed', 'terminal_failure', 'deleted')
      )
  )
returning recording_id, tenant_id, reservation_id, capture_epoch, state, stop_operation_id, stop_requested_at,
    capture_completed_at, committed_at, updated_at, created_at;

-- name: LockRecordingJobClaimRequest :exec
select pg_advisory_xact_lock(hashtextextended(sqlc.arg(claim_request_id)::text, 0));

-- name: GetRecordingCaptureCompletionIdentity :one
select recording_id from recording_jobs where id = sqlc.arg(job_id) and kind = 'capture';

-- name: RecordingClaimIsDue :one
-- False means that no claim of this kind can return a job in the next within_seconds unless a job is written: none is
-- pending and available by then, and this request was not answered with one before.
select (exists (
    select 1 from recording_jobs job
    where job.kind = sqlc.arg(kind) and job.state = 'pending'
      and job.available_at <= now() + make_interval(secs => sqlc.arg(within_seconds)::double precision)
) or exists (
    select 1 from recording_job_attempt_authorities authority where authority.claim_request_id = sqlc.arg(claim_request_id)
))::boolean as due;

-- name: ClaimRecordingJob :one
with claimant as (
    select sfu_node from recording_colocated_capture_workers
    where worker_id::text = sqlc.arg(lease_owner)::text
), candidate as (
    select recording_jobs.id, recovery.source_expires_at as recovery_expires_at,
        (recording_jobs.kind = 'capture' and recording_capture_finishable(recording_jobs.recording_id))::boolean as completion_only,
        (case when recording_jobs.kind = 'transcription'
                then recording_transcription_source_expires_at(recording_jobs.recording_id, recording_pipelines.capture_completed_at, episodes.config_snapshot)
                else recording_pipelines.capture_completed_at +
                    (recording_deferred_retention_seconds(episodes.config_snapshot) * interval '1 second')
            end) as source_expires_at
    from recording_jobs
    join recording_pipelines on recording_pipelines.recording_id = recording_jobs.recording_id
    join recording_reservations on recording_reservations.id = recording_pipelines.reservation_id
    join recordings on recordings.id = recording_jobs.recording_id
        and recordings.tenant_id = recording_jobs.tenant_id
        and recordings.status <> 'deleted'
    join episodes on episodes.id = recording_jobs.episode_id
    left join recording_completion_recoveries recovery on recovery.job_id = recording_jobs.id
    -- An operator's recovery opens one attempt past the three.
    cross join lateral (
        select recording_jobs.kind = 'capture' and (recording_capture_completion_attempts(recording_jobs.id) < 3
            or (recovery.fencing_generation = recording_jobs.fencing_generation
                and exists (select 1 from recording_bundles where recording_id = recording_jobs.recording_id)
                and recording_capture_finish_epoch(recording_jobs.recording_id) is not null)) as attempt_left
    ) completion
    -- Transcription preparation runs inside the API, so a render worker claims render jobs only.
    where recording_jobs.kind = sqlc.arg(kind)
      and recording_jobs.state = 'pending'
      and (recording_jobs.kind <> 'transcription' or sqlc.arg(transcription_enabled)::boolean)
      and (recording_jobs.kind not in ('render', 'transcription') or
          (case when recording_jobs.kind = 'transcription'
                then recording_transcription_source_expires_at(recording_jobs.recording_id, recording_pipelines.capture_completed_at, episodes.config_snapshot)
                else recording_pipelines.capture_completed_at +
                    (recording_deferred_retention_seconds(episodes.config_snapshot) * interval '1 second')
            end) > clock_timestamp())
      and (recording_jobs.kind not in ('render', 'transcription') or
          coalesce((select max(history.retried_at) from recording_job_failure_history history where history.job_id = recording_jobs.id), recording_jobs.created_at) + sqlc.arg(maximum_render_seconds)::integer * interval '1 second' > clock_timestamp())
      and recording_jobs.available_at <= now()
      and (recovery.job_id is null or recovery.source_expires_at > clock_timestamp())
      -- A colocated worker takes only the captures of its own node, and retries one it failed until three
      -- of its attempts failed within ten minutes. Everyone else leaves a capture to it for the grace while it is healthy, has a
      -- slot free for that capture and may still retry it.
      and (recording_jobs.kind <> 'capture' or case
          when exists (select 1 from claimant)
              then sqlc.arg(colocated_grace_seconds)::integer > 0
                  and episodes.config_snapshot->'media_plane_binding'->>'provider' = 'chalk_sfu'
                  and episodes.config_snapshot->'media_plane_binding'->>'node' = (select sfu_node from claimant)
                  and recording_capture_colocated_retry_open(recording_jobs.id)
          else recording_jobs.recording_id not in (
              select held.recording_id from recording_captures_held_colocated(sqlc.arg(colocated_grace_seconds)::integer) as held(recording_id))
          end)
      -- A capture takes a recorder slot only once someone in the call publishes media through the media plane (#1910).
      -- Anonymous public Spaces join and never connect, and each used to hold a slot for its whole linger. Until the
      -- first publication the job waits pending; a stop before then ends it in RecoverExpiredRecordingJobs. Only
      -- automatic recordings wait: a host who presses Record gets the recorder at once, so the recording reaches ready
      -- and can be stopped. A job that already ran an attempt keeps its retries and completion-only finish regardless.
      and (recording_jobs.kind <> 'capture' or recording_jobs.attempt_count > 0
          or episodes.config_snapshot->'artifact_policy'->'recording'->>'mode' is distinct from 'automatic' or exists (
          select 1 from sync_publication_grant_reservations published
          where published.tenant_id = recording_jobs.tenant_id and published.episode_id = recording_jobs.episode_id
            and published.status = 'confirmed' and published.control_revision is not null))
      and (recording_jobs.kind <> 'capture' or recording_pipelines.stop_requested_at is null or sqlc.arg(supports_completion_only)::boolean)
      and (recording_jobs.kind <> 'capture' or recording_pipelines.stop_requested_at is null or completion.attempt_left)
      -- A capture has no last attempt while the class runs: past its limit it only retries more slowly.
      and (recording_jobs.kind = 'capture' or recording_jobs.attempt_count < recording_jobs.attempt_limit)
      and (recording_jobs.kind <> 'capture' or recording_pipelines.stop_operation_id is null or
          (completion.attempt_left and recording_capture_finishable(recording_jobs.recording_id)))
      and (recording_jobs.kind <> 'capture' or
          (recording_reservations.state = 'reserved' and recording_reservations.ends_at > now()) or
          (completion.attempt_left and recording_capture_finishable(recording_jobs.recording_id)))
      and ((recording_jobs.kind = 'capture' and recording_pipelines.state in ('reserved', 'retryable_failure'))
        or (recording_jobs.kind = 'transcription' and recording_pipelines.capture_completed_at is not null
            and recording_pipelines.state <> 'deleted')
        or (recording_jobs.kind = 'render' and recording_pipelines.state in ('render_queued', 'retryable_failure')))
      -- These jobs read the media with the key and the presentation of the pipeline's epoch. One that lacks either can
      -- never run, and picked here it would stand in front of every other recording's job on each claim.
      and (recording_jobs.kind not in ('render', 'transcription') or (recording_pipelines.capture_ready_at is not null
          and exists (select 1 from recording_presentations presentation
              where presentation.recording_id = recording_jobs.recording_id and presentation.tenant_id = recording_jobs.tenant_id
                and presentation.capture_epoch = recording_pipelines.capture_epoch)
          and exists (select 1 from recording_data_keys data_key
              where data_key.recording_id = recording_jobs.recording_id and data_key.tenant_id = recording_jobs.tenant_id
                and data_key.capture_epoch = recording_pipelines.capture_epoch)))
    -- Captures go to the class that has waited longest. Every capture is available from the epoch, so available_at says
    -- nothing about its turn, and a class whose recorder died keeps its place ahead of younger ones.
    order by recording_jobs.priority desc,
        case when recording_jobs.kind = 'capture' then recording_jobs.created_at else recording_jobs.available_at end, recording_jobs.id
    for update of recording_jobs, recording_pipelines skip locked
    limit 1
), leased as (
    update recording_jobs
    set state = 'leased',
        attempt_count = attempt_count + 1,
        lease_token = sqlc.arg(lease_token),
        lease_owner = sqlc.arg(lease_owner),
		lease_expires_at = case when recording_jobs.kind in ('render', 'transcription')
			then least(sqlc.arg(lease_expires_at)::timestamptz, candidate.source_expires_at,
				coalesce((select max(history.retried_at) from recording_job_failure_history history where history.job_id = recording_jobs.id), recording_jobs.created_at) + sqlc.arg(maximum_render_seconds)::integer * interval '1 second')
            when candidate.completion_only then least(sqlc.arg(lease_expires_at)::timestamptz,
                candidate.recovery_expires_at, recording_capture_salvage_deadline(recording_jobs.recording_id))
            else least(sqlc.arg(lease_expires_at)::timestamptz, candidate.recovery_expires_at) end,
        fencing_generation = fencing_generation + 1,
        updated_at = now()
    from candidate
    where recording_jobs.id = candidate.id
    returning recording_jobs.id, recording_jobs.tenant_id, recording_jobs.episode_id,
        recording_jobs.recording_id, recording_jobs.kind, recording_jobs.idempotency_key,
        recording_jobs.payload_schema_version, recording_jobs.state, recording_jobs.priority,
        recording_jobs.available_at, recording_jobs.attempt_count, recording_jobs.attempt_limit,
        recording_jobs.lease_token, recording_jobs.lease_owner, recording_jobs.lease_expires_at,
        recording_jobs.fencing_generation, recording_jobs.error_code, recording_jobs.error_detail,
        recording_jobs.terminal_at, recording_jobs.updated_at, recording_jobs.created_at,
        candidate.completion_only
), pipeline as (
    update recording_pipelines
    set state = case
            when leased.kind = 'capture' then 'capture_leased'
            when leased.kind = 'render' then 'rendering'
            else recording_pipelines.state
        end,
        capture_epoch = case when leased.kind <> 'capture' then capture_epoch when not leased.completion_only then capture_epoch + 1
            else coalesce(recording_capture_finish_epoch(leased.recording_id), capture_epoch) end,
        updated_at = now()
    from leased
    where recording_pipelines.recording_id = leased.recording_id
      and (leased.kind <> 'capture' or leased.completion_only or recording_pipelines.stop_operation_id is null)
      and ((leased.kind = 'capture' and recording_pipelines.state in ('reserved', 'retryable_failure'))
        or (leased.kind = 'transcription' and recording_pipelines.capture_completed_at is not null
            and recording_pipelines.state <> 'deleted')
        or (leased.kind = 'render' and recording_pipelines.state in ('render_queued', 'retryable_failure')))
    returning recording_pipelines.recording_id, recording_pipelines.capture_epoch
)
select leased.id, leased.tenant_id, leased.episode_id, leased.recording_id, leased.kind,
    leased.idempotency_key, leased.payload_schema_version, leased.state, leased.priority,
    leased.available_at, leased.attempt_count, leased.attempt_limit, leased.lease_token,
    leased.lease_owner, leased.lease_expires_at, leased.fencing_generation, leased.error_code,
    leased.error_detail, leased.terminal_at, leased.updated_at, leased.created_at,
    coalesce((select max(history.retried_at) from recording_job_failure_history history where history.job_id = leased.id), leased.created_at)::timestamptz as execution_started_at,
    pipeline.capture_epoch, leased.completion_only, recording_reservations.space_id,
    recording_reservations.policy_snapshot_version, recording_reservations.ends_at,
    recording_pipelines.capture_completed_at, recording_pipelines.capture_ready_at,
	recording_presentations.presentation_handle,
	recording_presentations.schema_version as presentation_schema_version,
	recording_presentations.profile_version as presentation_profile_version,
	recording_presentations.presentation_sha256,
	recording_presentations.duration_millis as presentation_duration_millis,
	recording_data_keys.key_handle as capture_key_handle
from leased
join pipeline on pipeline.recording_id = leased.recording_id
join recording_pipelines on recording_pipelines.recording_id = leased.recording_id
join recording_reservations on recording_reservations.id = recording_pipelines.reservation_id
left join recording_presentations
  on recording_presentations.tenant_id = leased.tenant_id
 and recording_presentations.recording_id = leased.recording_id
 and recording_presentations.capture_epoch = pipeline.capture_epoch
left join recording_data_keys
  on recording_data_keys.tenant_id = leased.tenant_id
 and recording_data_keys.recording_id = leased.recording_id
 and recording_data_keys.capture_epoch = pipeline.capture_epoch;

-- name: ListRecordingJobsWithoutSource :many
-- The jobs that ClaimRecordingJob passes over because their capture has no key or no presentation.
select jobs.id, jobs.tenant_id, jobs.episode_id, jobs.recording_id, jobs.kind, jobs.created_at,
    pipelines.capture_epoch, source.has_presentation, source.has_key
from recording_jobs jobs
join recording_pipelines pipelines on pipelines.recording_id = jobs.recording_id
cross join lateral (
    select exists (select 1 from recording_presentations presentation
            where presentation.recording_id = jobs.recording_id and presentation.tenant_id = jobs.tenant_id
              and presentation.capture_epoch = pipelines.capture_epoch) as has_presentation,
        exists (select 1 from recording_data_keys data_key
            where data_key.recording_id = jobs.recording_id and data_key.tenant_id = jobs.tenant_id
              and data_key.capture_epoch = pipelines.capture_epoch) as has_key
) source
where jobs.kind in ('render', 'transcription') and jobs.state = 'pending'
  and pipelines.capture_completed_at is not null and pipelines.state <> 'deleted'
  and (pipelines.capture_ready_at is null or not source.has_presentation or not source.has_key)
order by jobs.created_at, jobs.id
limit 100;

-- name: GetRecordingJobAttemptAuthorityByClaimRequest :one
select authority.job_id, authority.attempt_count, authority.fencing_generation,
    authority.capture_epoch, authority.claim_request_id, authority.kind,
    authority.lease_owner, authority.lease_token, authority.lease_expires_at,
    authority.envelope_bytes, authority.envelope_digest, authority.issued_at,
    jobs.tenant_id, jobs.episode_id, jobs.recording_id, jobs.idempotency_key,
    jobs.payload_schema_version, jobs.state, jobs.priority, jobs.available_at,
    jobs.attempt_limit, jobs.error_code, jobs.error_detail, jobs.terminal_at,
    jobs.updated_at, jobs.created_at,
    coalesce((select max(history.retried_at) from recording_job_failure_history history where history.job_id = jobs.id and history.fencing_generation < authority.fencing_generation), jobs.created_at)::timestamptz as execution_started_at, reservations.space_id,
    reservations.policy_snapshot_version, reservations.ends_at, pipelines.capture_completed_at
from recording_job_attempt_authorities authority
join recording_jobs jobs on jobs.id = authority.job_id
join recording_pipelines pipelines on pipelines.recording_id = jobs.recording_id
join recording_reservations reservations on reservations.id = pipelines.reservation_id
where authority.claim_request_id = sqlc.arg(claim_request_id)
  and authority.kind = jobs.kind;

-- name: InsertRecordingJobAttemptAuthority :one
insert into recording_job_attempt_authorities (
    job_id, attempt_count, fencing_generation, capture_epoch, claim_request_id,
    kind, lease_owner, lease_token, lease_expires_at, envelope_bytes,
    envelope_digest, issued_at
)
values (
    sqlc.arg(job_id), sqlc.arg(attempt_count), sqlc.arg(fencing_generation),
    sqlc.arg(capture_epoch), sqlc.arg(claim_request_id), sqlc.arg(kind),
    sqlc.arg(lease_owner), sqlc.arg(lease_token), sqlc.arg(lease_expires_at),
    sqlc.arg(envelope_bytes), sqlc.arg(envelope_digest), sqlc.arg(issued_at)
)
returning job_id, attempt_count, fencing_generation, capture_epoch,
    claim_request_id, kind, lease_owner, lease_token, lease_expires_at,
    envelope_bytes, envelope_digest, issued_at;

-- name: HeartbeatRecordingJob :one
update recording_jobs
set lease_expires_at = case when recording_jobs.kind in ('render', 'transcription') then least(
        sqlc.arg(lease_expires_at)::timestamptz,
        (select (convert_from(authority.envelope_bytes, 'UTF8')::jsonb ->> 'hard_deadline')::timestamptz
         from recording_job_attempt_authorities authority
         where authority.job_id = recording_jobs.id
           and authority.attempt_count = recording_jobs.attempt_count
           and authority.fencing_generation = recording_jobs.fencing_generation),
        (select case when recording_jobs.kind = 'transcription'
            then recording_transcription_source_expires_at(recording_jobs.recording_id, pipelines.capture_completed_at, episodes.config_snapshot)
            else pipelines.capture_completed_at + (recording_deferred_retention_seconds(episodes.config_snapshot) * interval '1 second')
         end
         from recording_pipelines pipelines
         join episodes on episodes.id = recording_jobs.episode_id
         where pipelines.recording_id = recording_jobs.recording_id))
        else least(sqlc.arg(lease_expires_at)::timestamptz,
            (select recovery.source_expires_at from recording_completion_recoveries recovery
             where recovery.job_id = recording_jobs.id),
            (select case when (convert_from(authority.envelope_bytes, 'UTF8')::jsonb ->> 'completion_only')::boolean is true
                         then recording_capture_salvage_deadline(recording_jobs.recording_id) end
             from recording_job_attempt_authorities authority
             where authority.job_id = recording_jobs.id
               and authority.attempt_count = recording_jobs.attempt_count
               and authority.fencing_generation = recording_jobs.fencing_generation)) end, updated_at = now()
where recording_jobs.id = sqlc.arg(id)
  and recording_jobs.state = 'leased'
  and recording_jobs.attempt_count = sqlc.arg(attempt_count)
  and recording_jobs.fencing_generation = sqlc.arg(fencing_generation)
  and recording_jobs.lease_token = sqlc.arg(lease_token)
  and recording_jobs.lease_owner = sqlc.arg(lease_owner)
  and recording_jobs.lease_expires_at > clock_timestamp()
  and exists (
      select 1 from recording_job_attempt_authorities authority
      where authority.job_id = recording_jobs.id
        and authority.kind = recording_jobs.kind
        and ((convert_from(authority.envelope_bytes, 'UTF8')::jsonb ->> 'completion_only')::boolean is not true
             or recording_capture_finishable(recording_jobs.recording_id))
        and (recording_jobs.kind not in ('render', 'transcription') or
            (convert_from(authority.envelope_bytes, 'UTF8')::jsonb ->> 'hard_deadline')::timestamptz > clock_timestamp())
        and authority.attempt_count = sqlc.arg(attempt_count)
        and authority.fencing_generation = sqlc.arg(fencing_generation)
        and authority.capture_epoch = sqlc.arg(capture_epoch)
        and authority.envelope_digest = sqlc.arg(envelope_digest)
        and authority.lease_token = sqlc.arg(lease_token)
        and authority.lease_owner = sqlc.arg(lease_owner)
  )
returning id, tenant_id, episode_id, recording_id, kind, idempotency_key,
    payload_schema_version, state, priority, available_at, attempt_count,
    attempt_limit, lease_token, lease_owner, lease_expires_at, fencing_generation,
    error_code, error_detail, terminal_at, updated_at, created_at, result_metadata;

-- name: CompleteRecordingJob :one
update recording_jobs
set state = 'succeeded', lease_token = null, lease_owner = null, lease_expires_at = null,
    terminal_at = now(), updated_at = now()
where id = sqlc.arg(id)
  and state = 'leased'
  and recording_jobs.attempt_count = sqlc.arg(attempt_count)
  and recording_jobs.fencing_generation = sqlc.arg(fencing_generation)
  and recording_jobs.lease_token = sqlc.arg(lease_token)
  and recording_jobs.lease_owner = sqlc.arg(lease_owner)
  and recording_jobs.lease_expires_at > now()
  and exists (
      select 1 from recording_job_attempt_authorities authority
      where authority.job_id = recording_jobs.id
        and authority.kind = recording_jobs.kind
        and authority.attempt_count = sqlc.arg(attempt_count)
        and authority.fencing_generation = sqlc.arg(fencing_generation)
        and authority.capture_epoch = sqlc.arg(capture_epoch)
        and authority.envelope_digest = sqlc.arg(envelope_digest)
        and authority.lease_token = sqlc.arg(lease_token)
        and authority.lease_owner = sqlc.arg(lease_owner)
  )
returning id, tenant_id, episode_id, recording_id, kind, idempotency_key,
    payload_schema_version, state, priority, available_at, attempt_count,
    attempt_limit, lease_token, lease_owner, lease_expires_at, fencing_generation,
    error_code, error_detail, terminal_at, updated_at, created_at, result_metadata;

-- name: RequestDeferredRecordingRender :one
-- Automatic capture completion queues the canonical MP4 export. Requests
-- reuse it, or create it for retained on-demand captures. A
-- terminally failed job may be manually retried five times; each old failure
-- is copied to append-only history before the same fenced job is requeued.
with candidate as (
    select pipelines.recording_id, pipelines.state, pipelines.capture_completed_at,
        episodes.config_snapshot
    from recording_pipelines pipelines
    join recordings on recordings.id = pipelines.recording_id
    join episodes on episodes.id = recordings.episode_id
    join tenants on tenants.id = pipelines.tenant_id
    where (sqlc.arg(allow_manual_retry)::boolean or tenants.recording_render_mode = 'automatic')
      and pipelines.recording_id = sqlc.arg(recording_id)
      and pipelines.tenant_id = sqlc.arg(tenant_id)
      and recordings.tenant_id = sqlc.arg(tenant_id)
      and recordings.status <> 'deleted'
    for update of pipelines for share of tenants
), existing as (
    select jobs.*
    from recording_jobs jobs
    join candidate on candidate.recording_id = jobs.recording_id
    where jobs.kind = 'render'
), retry_tally as (
    select existing.id as job_id, count(history.job_id)::integer as retry_count
    from existing
    left join recording_job_failure_history history on history.job_id = existing.id
    group by existing.id
), archived_failure as (
    insert into recording_job_failure_history (
        job_id, manual_retry_count, attempt_count, fencing_generation,
        error_code, error_detail, failed_at
    )
    select existing.id, retry_tally.retry_count + 1, existing.attempt_count,
        existing.fencing_generation, existing.error_code, existing.error_detail,
        coalesce(existing.terminal_at, existing.updated_at)
    from existing
    join retry_tally on retry_tally.job_id = existing.id
    join candidate on candidate.recording_id = existing.recording_id
    where existing.state = 'terminal_failure'
      and sqlc.arg(allow_manual_retry)::boolean
      and retry_tally.retry_count < 5
      and candidate.capture_completed_at +
          (recording_deferred_retention_seconds(candidate.config_snapshot) * interval '1 second') > clock_timestamp()
    on conflict (job_id, manual_retry_count) do nothing
    returning job_id, manual_retry_count
), retried as (
    update recording_jobs jobs
    set state = 'pending', available_at = now(), attempt_count = 0,
        lease_token = null, lease_owner = null, lease_expires_at = null,
        error_code = null, error_detail = null, terminal_at = null, updated_at = now()
    from archived_failure
    where jobs.id = archived_failure.job_id
      and jobs.state = 'terminal_failure'
    returning jobs.*
), inserted as (
    insert into recording_jobs (
        id, tenant_id, episode_id, recording_id, kind, idempotency_key,
        payload_schema_version, state, priority, available_at, attempt_limit
    )
    select sqlc.arg(render_job_id), recordings.tenant_id, recordings.episode_id,
        recordings.id, 'render', 'render:' || recordings.id::text,
        sqlc.arg(payload_schema_version), 'pending', sqlc.arg(priority), now(),
        sqlc.arg(attempt_limit)
    from candidate
    join recordings on recordings.id = candidate.recording_id
    where candidate.state = 'capture_complete'
      and candidate.capture_completed_at is not null
      and candidate.capture_completed_at +
          (recording_deferred_retention_seconds(candidate.config_snapshot) * interval '1 second') > clock_timestamp()
    on conflict (recording_id, kind) do nothing
    returning *
), backfill_journey as (
    insert into observability_journey_events (
        event_id, journey_id, sequence, occurred_at, name, phase, state,
        origin_kind, first_observed_layer, upstream_visibility, trace_id, span_id, attributes
    )
    select inserted.id, coalesce(sqlc.narg(journey_id)::uuid, inserted.recording_id),
        coalesce((select max(sequence) + 1 from observability_journey_events
                  where journey_id = coalesce(sqlc.narg(journey_id)::uuid, inserted.recording_id)), 0),
        now(), 'recording.render.queued', 'render', 'queued', 'worker', 'api', 'visible',
        sqlc.narg(trace_id)::text, sqlc.narg(span_id)::text,
        jsonb_build_object('tenant_id', inserted.tenant_id, 'episode_id', inserted.episode_id,
            'recording_id', inserted.recording_id, 'render_job_id', inserted.id, 'trigger', 'backfill')
    from inserted
    where not sqlc.arg(allow_manual_retry)::boolean
), queued as (
    update recording_pipelines
    set state = 'render_queued', updated_at = now()
    where recording_pipelines.recording_id in (
        select recording_id from inserted union all select recording_id from retried
    )
      and recording_pipelines.state in ('capture_complete', 'terminal_failure')
    returning recording_pipelines.recording_id
)
select existing.*, (sqlc.arg(allow_manual_retry)::boolean and existing.state = 'terminal_failure' and retry_tally.retry_count >= 5) as retry_limit_reached
from existing
join retry_tally on retry_tally.job_id = existing.id
where not sqlc.arg(allow_manual_retry)::boolean or existing.state <> 'terminal_failure' or retry_tally.retry_count >= 5
union all
select retried.*, false as retry_limit_reached from retried
union all
select inserted.*, false as retry_limit_reached from inserted
limit 1;

-- name: ListRecordingDeferredArtifactStates :many
with selected as (
	select recordings.id, recordings.status as recording_status, recordings.failure_code as recording_failure_code, recordings.storage_key,
		pipelines.state as pipeline_state, pipelines.capture_completed_at,
		(pipelines.capture_completed_at +
			(recording_deferred_retention_seconds(episodes.config_snapshot) * interval '1 second'))::timestamptz as source_expires_at,
		case
			when episodes.config_snapshot #>> '{artifact_policy,transcription,mode}' in ('on_demand', 'automatic')
				then episodes.config_snapshot #>> '{artifact_policy,transcription,mode}'
			else 'disabled'
		end::text as transcription_policy,
		artifacts.recording_id is not null as has_artifact,
		artifacts.expires_at as artifact_expires_at,
        coalesce(capture.result_metadata ->> 'capture_stop_reason', '')::text as capture_stop_reason,
        capture.error_code as capture_error_code
    from recordings
    left join recording_pipelines pipelines on pipelines.recording_id = recordings.id
    join episodes on episodes.id = recordings.episode_id
    left join recording_artifacts artifacts on artifacts.recording_id = recordings.id
    left join recording_jobs capture on capture.recording_id = recordings.id and capture.kind = 'capture'
    where recordings.id = any(sqlc.arg(recording_ids)::uuid[])
      and recordings.tenant_id = sqlc.arg(tenant_id)
      and recordings.status <> 'deleted'
), export_job as (
    select jobs.recording_id, jobs.id, jobs.state, jobs.error_code
    from recording_jobs jobs
    join selected on selected.id = jobs.recording_id
    where jobs.kind = 'render'
), transcription_job as (
    select jobs.recording_id, jobs.state, jobs.error_code
    from recording_jobs jobs
    join selected on selected.id = jobs.recording_id
    where jobs.kind = 'transcription'
)
select selected.id as recording_id,
    case
        when selected.capture_completed_at is null and (selected.pipeline_state = 'terminal_failure' or selected.recording_status = 'failed') then 'failed'
        when selected.capture_completed_at is null and selected.recording_status = 'completed' then 'expired'
        when selected.capture_completed_at is null then 'pending'
        when selected.source_expires_at <= clock_timestamp() then 'expired'
        else 'available'
	end as source_status,
	selected.source_expires_at,
    selected.capture_stop_reason,
	selected.transcription_policy,
	case
		when selected.transcription_policy = 'disabled' then 'none'
		when transcription_source.status = 'ready' and transcription_source.expires_at > clock_timestamp() then 'ready'
		when transcription_source.expires_at <= clock_timestamp() or transcription_source.status in ('cleanup_pending', 'deleting', 'deleted') then 'expired'
        when transcription_job.error_code in ('recording_source_expired', 'render_deadline_exceeded') then 'expired'
		when selected.capture_completed_at is null and (selected.pipeline_state = 'terminal_failure' or selected.recording_status = 'failed') then 'failed'
		when selected.capture_completed_at is null and selected.recording_status = 'completed' then 'expired'
		when selected.capture_completed_at is null then 'pending'
		when selected.source_expires_at <= clock_timestamp() then 'expired'
		when transcription_job.state = 'terminal_failure' then 'failed'
		when transcription_job.state in ('pending', 'leased', 'retryable_failure') then 'pending'
		else 'none'
	end::text as transcription_preparation_status,
	-- The transcription source has its own window, never longer than the recording source window; a disabled policy has none.
	(case when selected.transcription_policy = 'disabled' then null else transcription_source.expires_at end)::timestamptz as transcription_source_expires_at,
    coalesce(transcription_job.error_code, '')::text as transcription_failure_code,
	export_job.id as export_job_id,
    case
        -- New deferred artifacts carry the capture-anchored expiry; imported
        -- legacy completed MP4s have a null expiry and remain readable.
        when selected.has_artifact and selected.artifact_expires_at is not null and selected.artifact_expires_at <= clock_timestamp() then 'unavailable'
        when selected.has_artifact then 'ready'
        when selected.recording_status = 'completed' and selected.storage_key is not null then 'ready'
        when selected.capture_completed_at is null then 'unavailable'
        when selected.source_expires_at <= clock_timestamp() then 'unavailable'
        when export_job.error_code in ('recording_source_expired', 'render_deadline_exceeded') then 'unavailable'
        when export_job.state in ('pending', 'leased', 'retryable_failure') then 'pending'
        when export_job.state = 'terminal_failure' then 'failed'
        else 'none'
    end as export_status,
    case when export_job.state = 'terminal_failure'
        and coalesce(export_job.error_code, '') not in ('recording_source_expired', 'render_deadline_exceeded')
        and (select count(*) from recording_job_failure_history history where history.job_id = export_job.id) < 5
        and selected.source_expires_at > clock_timestamp() then true else false end as retryable,
    case
        when selected.has_artifact and selected.artifact_expires_at <= clock_timestamp() then 'recording_expired'
        when selected.has_artifact or (selected.recording_status = 'completed' and selected.storage_key is not null) then ''
        when selected.recording_failure_code in ('nothing_to_record', 'no_recorder_free') then selected.recording_failure_code
        when selected.capture_completed_at is null and (selected.pipeline_state = 'terminal_failure' or selected.recording_status = 'failed') then coalesce(selected.capture_error_code, 'capture_failed')
        when selected.capture_completed_at is null then ''
        when selected.source_expires_at <= clock_timestamp() then 'recording_source_expired'
        when export_job.state = 'terminal_failure' then coalesce(export_job.error_code, 'render_failed')
        else ''
    end::text as failure_code,
    case
        when selected.has_artifact and selected.artifact_expires_at <= clock_timestamp() then 'The recording has expired.'
        when selected.has_artifact or (selected.recording_status = 'completed' and selected.storage_key is not null) then ''
        when selected.recording_failure_code = 'nothing_to_record' then 'Nobody had a microphone, camera or screen on, so there was nothing to record.'
        when selected.recording_failure_code = 'no_recorder_free' then 'The call ended before a recorder was free, so nothing was recorded.'
        when selected.capture_completed_at is null and (selected.pipeline_state = 'terminal_failure' or selected.recording_status = 'failed') then 'The recording capture did not complete.'
        when selected.capture_completed_at is null then ''
        when selected.source_expires_at <= clock_timestamp() or export_job.error_code = 'recording_source_expired' then 'The recording source expired before rendering completed.'
        when export_job.error_code = 'render_deadline_exceeded' then 'The recording could not be rendered before its deadline.'
        when export_job.state = 'terminal_failure' then 'The recording could not be rendered.'
        else ''
    end::text as failure_message
from selected
left join export_job on export_job.recording_id = selected.id
left join transcription_job on transcription_job.recording_id = selected.id
left join recording_transcription_sources transcription_source on transcription_source.recording_id = selected.id
    and transcription_source.tenant_id = sqlc.arg(tenant_id);

-- name: GetCompletedCaptureRecordingJob :one
-- A capture that ended without media is settled too: a retry whose answer was lost gets the same terminal job.
select jobs.*
from recording_jobs jobs
join recording_pipelines pipelines on pipelines.recording_id = jobs.recording_id
join recording_job_attempt_authorities authority
  on authority.job_id = jobs.id
 and authority.kind = jobs.kind
 and authority.attempt_count = jobs.attempt_count
 and authority.fencing_generation = jobs.fencing_generation
where jobs.id = sqlc.arg(id)
  and jobs.kind = 'capture'
  and ((jobs.state = 'succeeded' and pipelines.capture_completed_at is not null)
    or (jobs.state = 'terminal_failure' and jobs.error_code = 'capture_empty'))
  and jobs.attempt_count = sqlc.arg(attempt_count)
  and jobs.fencing_generation = sqlc.arg(fencing_generation)
  and authority.capture_epoch = sqlc.arg(capture_epoch)
  and authority.envelope_digest = sqlc.arg(envelope_digest)
  and authority.lease_token = sqlc.arg(lease_token)
  and authority.lease_owner = sqlc.arg(lease_owner);

-- name: CountCommittedCaptureBundles :one
-- A gap bundle holds no media: a capture whose committed bundles are all gaps recorded nothing.
select (count(*) filter (where bundles.codec <> 'gap'))::integer as media_bundle_count,
    (count(*) filter (where bundles.codec = 'gap'))::integer as gap_bundle_count
from recording_jobs jobs
left join recording_bundles bundles on bundles.recording_id = jobs.recording_id
where jobs.id = sqlc.arg(job_id);

-- name: GetRecordingStartCorrelation :one
-- The Episode journey and trace the Recording's start belongs to. Recorder work joins them
-- instead of opening a journey of its own. A Recording without a start operation uses its own id,
-- as the journey ledger does.
select coalesce(start_operation.journey_id, jobs.recording_id)::uuid as journey_id,
    start_operation.producing_trace_id as trace_id
from recording_jobs jobs
left join sync_recordings recording on recording.recording_id = jobs.recording_id and recording.tenant_id = jobs.tenant_id
left join sync_external_operations start_operation on start_operation.external_operation_id = recording.start_external_operation_id
    and start_operation.tenant_id = jobs.tenant_id and start_operation.episode_id = jobs.episode_id
    and start_operation.recording_id = jobs.recording_id and start_operation.operation_name = 'start_recording'
where jobs.id = sqlc.arg(job_id);

-- name: CompleteCaptureRecordingJob :one
-- A stop is confirmed by the capture-stopped operation of a manual stop, or by the end of the Episode that
-- requested it when the completing attempt is the worker that captured to that end: an ending Episode stops its
-- recordings with no capture-stopped operation of their own. A completion-only recovery after a lost worker is
-- still salvage, because nobody flushed the tail.
with completion_eligibility as materialized (
    select jobs.id,
        recording_capture_finishable(jobs.recording_id) as completion_available,
        (recording_capture_stop_confirmed(jobs.recording_id) or (
            exists (
                select 1 from recording_job_attempt_authorities authority
                where authority.job_id = jobs.id and authority.kind = jobs.kind
                  and authority.attempt_count = jobs.attempt_count
                  and authority.fencing_generation = jobs.fencing_generation
                  and authority.lease_token = jobs.lease_token
                  -- The planner may test this on every authority row, so an envelope that is not a JSON object
                  -- counts as not completion-only instead of failing the whole statement.
                  and case when convert_from(authority.envelope_bytes, 'UTF8') is json object
                      then (convert_from(authority.envelope_bytes, 'UTF8')::jsonb ->> 'completion_only')::boolean is not true
                      else true end
            )
            and exists (
                select 1 from recording_pipelines pipeline
                join sync_external_operations operation on operation.external_operation_id = pipeline.stop_operation_id
                    and operation.tenant_id = jobs.tenant_id and operation.episode_id = jobs.episode_id
                join episodes episode on episode.id = operation.episode_id and episode.tenant_id = operation.tenant_id
                where pipeline.recording_id = jobs.recording_id
                  and operation.operation_name in ('end_episode', 'tenant_end_episode', 'maximum_episode_duration_expired')
                  and operation.status = 'applied' and episode.status = 'ended'
            )
        )) as stop_confirmed
    from recording_jobs jobs
    where jobs.id = sqlc.arg(id) and jobs.kind = 'capture'
), completed as (
    update recording_jobs
    set state = 'succeeded', lease_token = null, lease_owner = null, lease_expires_at = null,
        error_code = null, error_detail = null, terminal_at = now(), updated_at = now()
    from completion_eligibility eligibility
    where recording_jobs.id = eligibility.id
      and kind = 'capture'
      and state = 'leased'
      and recording_jobs.attempt_count = sqlc.arg(attempt_count)
      and recording_jobs.fencing_generation = sqlc.arg(fencing_generation)
      and recording_jobs.lease_token = sqlc.arg(lease_token)
      and recording_jobs.lease_owner = sqlc.arg(lease_owner)
      and recording_jobs.lease_expires_at > now()
      and exists (
          select 1 from recording_job_attempt_authorities authority
          where authority.job_id = recording_jobs.id
            and authority.kind = recording_jobs.kind
            and ((convert_from(authority.envelope_bytes, 'UTF8')::jsonb ->> 'completion_only')::boolean is not true
                 or eligibility.completion_available)
            and authority.attempt_count = sqlc.arg(attempt_count)
            and authority.fencing_generation = sqlc.arg(fencing_generation)
            and authority.capture_epoch = sqlc.arg(capture_epoch)
            and authority.envelope_digest = sqlc.arg(envelope_digest)
            and authority.lease_token = sqlc.arg(lease_token)
            and authority.lease_owner = sqlc.arg(lease_owner)
      )
    returning recording_jobs.*
), pipeline as (
    update recording_pipelines
    set state = case when tenants.recording_render_mode = 'automatic' then 'render_queued' else 'capture_complete' end,
        capture_completed_at = now(), updated_at = now(),
        -- An attempt that ended before it stored anything has no key. The media is under the newest epoch that has one.
        capture_epoch = coalesce(recording_capture_finish_epoch(recording_pipelines.recording_id), capture_epoch),
        capture_media_bundle_count = sqlc.arg(media_bundle_count), capture_gap_bundle_count = sqlc.arg(gap_bundle_count),
        capture_track_count = sqlc.narg(track_count), capture_packet_count = sqlc.narg(packet_count),
        capture_completeness = case when eligibility.completion_available and not eligibility.stop_confirmed then 'partial' else 'complete' end
    from completed
    join tenants on tenants.id = completed.tenant_id
    join completion_eligibility eligibility on eligibility.id = completed.id
    where recording_pipelines.recording_id = completed.recording_id
    returning recording_pipelines.recording_id, recording_pipelines.reservation_id, recording_pipelines.capture_completed_at
), salvage_event as (
    insert into observability_journey_events (
        event_id, journey_id, sequence, occurred_at, name, phase, state,
        origin_kind, first_observed_layer, upstream_visibility, parent_event_id, trace_id, span_id, attributes
    )
    select gen_random_uuid(), coalesce(start_operation.journey_id, completed.recording_id),
        coalesce((select max(sequence) + 1 from observability_journey_events
                  where journey_id = coalesce(start_operation.journey_id, completed.recording_id)), 0),
        now(), 'recording.capture.salvaged', 'capture_completion', 'succeeded', 'server', 'api', 'visible',
        start_operation.parent_journey_event_id, sqlc.narg(trace_id), sqlc.narg(span_id),
        jsonb_build_object('recording_id', completed.recording_id, 'capture_epoch', sqlc.arg(capture_epoch)::bigint,
                           'reason', 'stop_unconfirmed', 'source', 'committed_bundles')
    from completed
    join completion_eligibility eligibility on eligibility.id = completed.id
    join sync_recordings recording on recording.recording_id = completed.recording_id and recording.tenant_id = completed.tenant_id
    left join sync_external_operations start_operation on start_operation.external_operation_id = recording.start_external_operation_id
        and start_operation.tenant_id = completed.tenant_id and start_operation.episode_id = completed.episode_id
        and start_operation.recording_id = completed.recording_id and start_operation.operation_name = 'start_recording'
    where eligibility.completion_available and not eligibility.stop_confirmed
    returning event_id
), reservation as (
    -- A completion that waited out a fault of the API gave its place back earlier, so what follows a finished capture
    -- must not depend on this release.
    select recording_pipelines.recording_id, recording_reservations.id,
        recording_reservations.participant_count, recording_reservations.input_bitrate_bps
    from pipeline
    join recording_pipelines on recording_pipelines.recording_id = pipeline.recording_id
    join recording_reservations on recording_reservations.id = pipeline.reservation_id
    where recording_reservations.state = 'reserved'
), capacity_release as (
    update recording_capacity
    set reserved_episodes = reserved_episodes - (select count(*) from reservation),
        reserved_participants = reserved_participants - coalesce((select sum(participant_count) from reservation), 0),
        reserved_input_bitrate_bps = reserved_input_bitrate_bps - coalesce((select sum(input_bitrate_bps) from reservation), 0),
        updated_at = now()
    where id = 1 and exists (select 1 from reservation)
    returning id
), reservation_release as (
    update recording_reservations
    set state = 'released', updated_at = now()
    where id in (select id from reservation)
      and exists (select 1 from capacity_release)
    returning id
), render_job as (
    insert into recording_jobs (
        id, tenant_id, episode_id, recording_id, kind, idempotency_key,
        payload_schema_version, state, priority, available_at, attempt_limit
    )
    select gen_random_uuid(), completed.tenant_id, completed.episode_id, completed.recording_id,
        'render', 'render:' || completed.recording_id::text,
        sqlc.arg(payload_schema_version), 'pending', sqlc.arg(priority), now(), sqlc.arg(attempt_limit)
    from completed
    join tenants on tenants.id = completed.tenant_id
    where tenants.recording_render_mode = 'automatic'
    on conflict (recording_id, kind) do nothing
    returning *
), render_journey as (
    insert into observability_journey_events (
        event_id, journey_id, sequence, occurred_at, name, phase, state,
        origin_kind, first_observed_layer, upstream_visibility, trace_id, span_id, attributes
    )
    select render_job.id, coalesce(sqlc.narg(journey_id)::uuid, render_job.recording_id),
        coalesce((select max(sequence) + 1 from observability_journey_events
                  where journey_id = coalesce(sqlc.narg(journey_id)::uuid, render_job.recording_id)), 0),
        now(), 'recording.render.queued', 'render', 'queued', 'worker', 'api', 'visible',
        sqlc.narg(trace_id)::text, sqlc.narg(span_id)::text,
        jsonb_build_object('tenant_id', render_job.tenant_id, 'episode_id', render_job.episode_id,
            'recording_id', render_job.recording_id, 'capture_job_id', completed.id,
            'render_job_id', render_job.id, 'trigger', 'automatic')
    from render_job join completed on completed.recording_id = render_job.recording_id
), transcription_job as (
    insert into recording_jobs (
        id, tenant_id, episode_id, recording_id, kind, idempotency_key,
        payload_schema_version, state, priority, available_at, attempt_limit
    )
    select sqlc.arg(render_job_id), completed.tenant_id, completed.episode_id, completed.recording_id, 'transcription',
        'transcription:' || completed.recording_id::text, sqlc.arg(payload_schema_version), 'pending',
        sqlc.arg(priority), now(), sqlc.arg(attempt_limit)
    from completed
    join episodes on episodes.id = completed.episode_id
    where sqlc.arg(transcription_enabled)::boolean
      and episodes.config_snapshot -> 'artifact_policy' -> 'transcription' ->> 'mode' in ('automatic', 'on_demand')
    on conflict (recording_id, kind) do nothing
), source_cleanup_objects as (
    select completed.tenant_id, completed.recording_id, allocations.object_key
    from completed
    join recording_bundle_allocations allocations
      on allocations.recording_id = completed.recording_id
     and allocations.state = 'committed'
    union all
    select completed.tenant_id, completed.recording_id, presentations.presentation_object_key
    from completed
    join recording_presentations presentations
      on presentations.recording_id = completed.recording_id
    union all
    select completed.tenant_id, completed.recording_id, presentations.asset_manifest_object_key
    from completed
    join recording_presentations presentations
      on presentations.recording_id = completed.recording_id
    union all
    select completed.tenant_id, completed.recording_id, assets.object_key
    from completed
    join recording_presentations presentations
      on presentations.recording_id = completed.recording_id
    join recording_presentation_assets assets
      on assets.presentation_handle = presentations.presentation_handle
), source_cleanup as (
    insert into transcription_cleanup_jobs (
        id, tenant_id, recording_id, transcript_id, object_key, object_kind, due_at
    )
    select gen_random_uuid(), objects.tenant_id, objects.recording_id, null,
        objects.object_key, 'recording_source', pipeline.capture_completed_at +
            (recording_deferred_retention_seconds(episodes.config_snapshot) * interval '1 second')
    from source_cleanup_objects objects
    join pipeline on pipeline.recording_id = objects.recording_id
    join recordings on recordings.id = objects.recording_id
    join episodes on episodes.id = recordings.episode_id
    on conflict (recording_id, object_key) do update set
        due_at = least(transcription_cleanup_jobs.due_at, excluded.due_at),
        updated_at = now()
)
-- Read pipeline's RETURNING row so publication follows its completion update.
-- The obligation commits with media and lease release, even if its immediate outbox insert fails.
select completed.*
from completed
join pipeline on pipeline.recording_id = completed.recording_id
where recording_publish_completed_capture_stop(pipeline.recording_id, sqlc.narg(trace_id)::text, sqlc.narg(span_id)::text);

-- name: FailRecordingJob :one
with failure_policy as (
    select jobs.id,
        (jobs.kind = 'capture' and ((sqlc.narg(error_code)::text in ('capture_completion_failed', 'capture_completion_unavailable', 'capture_stop_publication_failed')
         and pipelines.stop_requested_at is not null)
         or recording_capture_finishable(jobs.recording_id)))::boolean as completion_failure,
        case when jobs.kind = 'capture' then recording_capture_completion_attempts(jobs.id) else 0 end as completion_attempts,
        -- The capture is not at fault, so this attempt counts toward no limit.
        (jobs.kind = 'capture' and (sqlc.narg(error_code)::text is not distinct from 'capture_stop_publication_failed'
         or (sqlc.narg(error_code)::text is not distinct from 'capture_completion_unavailable'
             and recording_capture_completion_retry_open(jobs.recording_id))))::boolean as uncounted,
        recording_capture_slow_retry_at(jobs.id) as slow_retry_at,
        sqlc.arg(terminal)::boolean as forced_terminal
    from recording_jobs jobs
    left join recording_pipelines pipelines on pipelines.recording_id = jobs.recording_id
    where jobs.id = sqlc.arg(id)
), failed as (
    update recording_jobs
    set state = case when failure_policy.forced_terminal then 'terminal_failure' when failure_policy.completion_failure then
            case when failure_policy.completion_attempts >= 3 and not failure_policy.uncounted then 'terminal_failure' else 'pending' end
        when kind <> 'capture' and attempt_count >= attempt_limit then 'terminal_failure' else 'pending' end,
        available_at = greatest(sqlc.arg(available_at), failure_policy.slow_retry_at),
        lease_token = null, lease_owner = null, lease_expires_at = null,
        error_code = sqlc.arg(error_code), error_detail = sqlc.arg(error_detail),
        terminal_at = case when failure_policy.forced_terminal then now() when failure_policy.completion_failure then
            case when failure_policy.completion_attempts >= 3 and not failure_policy.uncounted then now() else null end
            when kind <> 'capture' and attempt_count >= attempt_limit then now() else null end,
        updated_at = now()
    from failure_policy
    where recording_jobs.id = failure_policy.id
      and state = 'leased'
      and recording_jobs.attempt_count = sqlc.arg(attempt_count)
      and recording_jobs.fencing_generation = sqlc.arg(fencing_generation)
      and recording_jobs.lease_token = sqlc.arg(lease_token)
      and recording_jobs.lease_owner = sqlc.arg(lease_owner)
      and recording_jobs.lease_expires_at > now()
      and exists (
          select 1 from recording_job_attempt_authorities authority
          where authority.job_id = recording_jobs.id
            and authority.kind = recording_jobs.kind
            and authority.attempt_count = sqlc.arg(attempt_count)
            and authority.fencing_generation = sqlc.arg(fencing_generation)
            and authority.capture_epoch = sqlc.arg(capture_epoch)
            and authority.envelope_digest = sqlc.arg(envelope_digest)
            and authority.lease_token = sqlc.arg(lease_token)
            and authority.lease_owner = sqlc.arg(lease_owner)
      )
    returning recording_jobs.*
), attempt_failure as (
    -- The job row keeps only its latest error and clears it on success; this row outlives a retry.
    insert into recording_job_attempt_failures (
        job_id, attempt_count, fencing_generation, kind, error_code, error_detail, lease_owner
    )
    select failed.id, failed.attempt_count, failed.fencing_generation, failed.kind,
        sqlc.arg(error_code), sqlc.arg(error_detail), sqlc.arg(lease_owner)
    from failed
    on conflict do nothing
), publication_failure as (
    insert into recording_capture_publication_failures(job_id, attempt_count, fencing_generation)
    select failed.id, failed.attempt_count, failed.fencing_generation from failed
    join failure_policy on failure_policy.id = failed.id
    where failure_policy.uncounted
    on conflict do nothing
), pipeline as (
    update recording_pipelines
    set state = case
            when (select kind from failed) = 'transcription' then recording_pipelines.state
            when (select state from failed) = 'terminal_failure' then 'terminal_failure'
            else 'retryable_failure'
        end,
        updated_at = now()
    from failed
    where recording_pipelines.recording_id = failed.recording_id
    returning recording_pipelines.recording_id, (select state from failed) as job_state
), failed_transcription_allocation_cleanup as (
    insert into transcription_cleanup_jobs (
        id, tenant_id, recording_id, transcript_id, object_key, object_kind, due_at
    )
    select gen_random_uuid(), allocations.tenant_id, allocations.recording_id, null,
        allocations.object_key, 'recording_source', now()
    from recording_render_object_allocations allocations
    join failed on failed.id = allocations.render_job_id
        and failed.attempt_count = allocations.attempt_count
        and failed.fencing_generation = allocations.fencing_generation
    where failed.kind = 'transcription'
      and allocations.purpose in ('transcription_manifest', 'transcription_audio')
      and allocations.state in ('allocated', 'committed')
      and not exists (
          select 1
          from recording_transcription_sources source
          where source.recording_id = allocations.recording_id
            and (
                source.manifest_allocation_id = allocations.id
                or exists (
                    select 1
                    from recording_transcription_source_chunks chunks
                    where chunks.recording_id = source.recording_id
                      and chunks.allocation_id = allocations.id
                )
            )
      )
    on conflict (recording_id, object_key) do nothing
    returning id
), reservation as (
    select recording_reservations.id, recording_reservations.participant_count, recording_reservations.input_bitrate_bps
    from pipeline
    join recording_pipelines on recording_pipelines.recording_id = pipeline.recording_id
    join recording_reservations on recording_reservations.id = recording_pipelines.reservation_id
    -- Completion records nothing, so a day of retries must not hold a place among the running recordings.
    where (pipeline.job_state = 'terminal_failure' or (select completion_failure and uncounted from failure_policy))
      and recording_reservations.state = 'reserved'
), capacity_release as (
    update recording_capacity
    set reserved_episodes = reserved_episodes - (select count(*) from reservation),
        reserved_participants = reserved_participants - coalesce((select sum(participant_count) from reservation), 0),
        reserved_input_bitrate_bps = reserved_input_bitrate_bps - coalesce((select sum(input_bitrate_bps) from reservation), 0),
        updated_at = now()
    where id = 1 and exists (select 1 from reservation)
    returning id
), reservation_release as (
    update recording_reservations
    set state = 'released', updated_at = now()
    where id in (select id from reservation)
      and exists (select 1 from capacity_release)
    returning id
)
select failed.id, failed.tenant_id, failed.episode_id, failed.recording_id, failed.kind, failed.idempotency_key,
    failed.payload_schema_version, failed.state, failed.priority, failed.available_at, failed.attempt_count,
    failed.attempt_limit, failed.lease_token, failed.lease_owner, failed.lease_expires_at, failed.fencing_generation,
    failed.error_code, failed.error_detail, failed.terminal_at, failed.updated_at, failed.created_at,
    (failed.state = 'pending' and (select slow_retry_at is not null from failure_policy))::boolean as retries_slowly
from failed cross join (select count(*) from reservation_release) released;

-- name: RelinquishCaptureRecordingJob :one
with locked as (
    select jobs.id
    from recording_jobs jobs
    join recording_pipelines pipeline on pipeline.recording_id = jobs.recording_id
    where jobs.id = sqlc.arg(id)
      and jobs.kind = 'capture'
      and jobs.state = 'leased'
      and jobs.attempt_count = sqlc.arg(attempt_count)
      and jobs.fencing_generation = sqlc.arg(fencing_generation)
      and jobs.lease_token = sqlc.arg(lease_token)
      and jobs.lease_owner = sqlc.arg(lease_owner)
      and jobs.lease_expires_at > now()
      and pipeline.stop_operation_id is null
      and pipeline.state in ('capture_leased', 'capturing_segmented')
      and exists (
          select 1 from recording_job_attempt_authorities authority
          where authority.job_id = jobs.id
            and authority.kind = 'capture'
            and authority.attempt_count = sqlc.arg(attempt_count)
            and authority.fencing_generation = sqlc.arg(fencing_generation)
            and authority.capture_epoch = sqlc.arg(capture_epoch)
            and authority.envelope_digest = sqlc.arg(envelope_digest)
            and authority.lease_token = sqlc.arg(lease_token)
            and authority.lease_owner = sqlc.arg(lease_owner)
      )
    for update of jobs, pipeline
), relinquished as (
    update recording_jobs
    set state = 'pending',
        available_at = now(),
        attempt_count = attempt_count - 1,
        lease_token = null,
        lease_owner = null,
        lease_expires_at = null,
        updated_at = now()
    from locked
    where recording_jobs.id = locked.id
    returning recording_jobs.id, tenant_id, episode_id, recording_id, kind, idempotency_key,
        payload_schema_version, state, priority, available_at, attempt_count,
        attempt_limit, lease_token, lease_owner, lease_expires_at, fencing_generation,
        error_code, error_detail, terminal_at, updated_at, created_at, result_metadata
), pipeline as (
    update recording_pipelines
    set state = 'retryable_failure', updated_at = now()
    from relinquished
    where recording_pipelines.recording_id = relinquished.recording_id
    returning recording_pipelines.recording_id
), result as (
    select relinquished.*
    from relinquished
    join pipeline on pipeline.recording_id = relinquished.recording_id
    union all
    select jobs.*
    from recording_jobs jobs
    join recording_pipelines current_pipeline on current_pipeline.recording_id = jobs.recording_id
    where jobs.id = sqlc.arg(id)
      and jobs.kind = 'capture'
      and jobs.state = 'pending'
      and jobs.attempt_count = sqlc.arg(attempt_count) - 1
      and jobs.fencing_generation = sqlc.arg(fencing_generation)
      and jobs.lease_token is null
      and jobs.lease_owner is null
      and jobs.lease_expires_at is null
      and current_pipeline.state = 'retryable_failure'
      and current_pipeline.stop_operation_id is null
      and not exists (select 1 from relinquished)
      and exists (
          select 1 from recording_job_attempt_authorities authority
          where authority.job_id = jobs.id
            and authority.kind = 'capture'
            and authority.attempt_count = sqlc.arg(attempt_count)
            and authority.fencing_generation = sqlc.arg(fencing_generation)
            and authority.capture_epoch = sqlc.arg(capture_epoch)
            and authority.envelope_digest = sqlc.arg(envelope_digest)
            and authority.lease_token = sqlc.arg(lease_token)
            and authority.lease_owner = sqlc.arg(lease_owner)
      )
)
select id, tenant_id, episode_id, recording_id, kind, idempotency_key,
    payload_schema_version, state, priority, available_at, attempt_count,
    attempt_limit, lease_token, lease_owner, lease_expires_at, fencing_generation,
    error_code, error_detail, terminal_at, updated_at, created_at, result_metadata
from result;

-- name: RecoverExpiredRecordingJobs :many
with completed_captures as materialized (
    -- Capture completion is durable even if the worker lost its stopped callback.
    -- Epoch zero predates recorder authority and needs explicit repair.
    -- Keep it alerting without letting it poison ordinary worker recovery.
    select pipelines.recording_id, pipelines.stop_operation_id, pipelines.capture_epoch
    from recording_pipelines pipelines
    join sync_recordings recording on recording.tenant_id = pipelines.tenant_id
        and recording.recording_id = pipelines.recording_id
    join sync_external_operations source on source.tenant_id = recording.tenant_id
        and source.space_id = recording.space_id and source.episode_id = recording.episode_id
        and source.recording_id = recording.recording_id
        and source.external_operation_id = pipelines.stop_operation_id
        and source.operation_name = 'stop_recording' and source.status = 'applied'
    where pipelines.capture_completed_at is not null
      and pipelines.capture_epoch > 0
      and recording.status = 'stopping'
      and not exists (select 1 from recording_capture_stop_publications publication where publication.recording_id = pipelines.recording_id)
      and recording.stop_external_operation_id = pipelines.stop_operation_id
      and not exists (
          select 1 from sync_external_operations operation
          where operation.tenant_id = recording.tenant_id
            and operation.episode_id = recording.episode_id
            and operation.operation_name = 'recording_capture_stopped'
            and operation.recording_id = recording.recording_id
            and operation.status in ('pending', 'applied')
            and operation.payload ->> 'stopOperationId' = pipelines.stop_operation_id::text
            and operation.payload ->> 'captureEpoch' = pipelines.capture_epoch::text
      )
    order by pipelines.capture_completed_at, pipelines.recording_id
    limit 100
    -- Fence parent deletion through the insert, without waiting on a busy row.
    for key share of pipelines skip locked
), recovered_capture_stops as (
    insert into recording_capture_stop_publications(recording_id, stop_operation_id, capture_epoch)
    select recording_id, stop_operation_id, capture_epoch
    from completed_captures
    on conflict (recording_id) do nothing
), expired as (
    select jobs.id, jobs.fencing_generation, pipelines.capture_completed_at, episodes.config_snapshot, jobs.state as prior_state, jobs.lease_owner as prior_lease_owner, ((jobs.kind in ('render', 'transcription') and
        (case when jobs.kind = 'transcription'
                then recording_transcription_source_expires_at(jobs.recording_id, pipelines.capture_completed_at, episodes.config_snapshot)
                else pipelines.capture_completed_at +
                    (recording_deferred_retention_seconds(episodes.config_snapshot) * interval '1 second')
            end) <= clock_timestamp())
        or (jobs.kind = 'capture' and pipelines.capture_ready_at is not null
            and recording_capture_salvage_deadline(jobs.recording_id) <= clock_timestamp())
        or exists (select 1 from recording_completion_recoveries recovery
                   where recovery.job_id = jobs.id and recovery.source_expires_at <= clock_timestamp())) as source_expired,
        jobs.kind in ('render', 'transcription') and
            coalesce((select max(history.retried_at) from recording_job_failure_history history where history.job_id = jobs.id), jobs.created_at) + sqlc.arg(maximum_render_seconds)::integer * interval '1 second' <= clock_timestamp() as execution_deadline_reached,
        (jobs.kind = 'capture' and pipelines.stop_requested_at is not null)::boolean as capture_stopped,
        (jobs.kind = 'capture' and recording_capture_finishable(jobs.recording_id))::boolean as completion_only,
        case when jobs.kind = 'capture' then recording_capture_completion_attempts(jobs.id) else 0 end as completion_attempts,
        -- The worker lost touch with the API while it completed, or died; the stored capture is not at fault.
        (jobs.kind = 'capture' and jobs.state = 'leased' and recording_capture_finishable(jobs.recording_id)
            and recording_capture_completion_retry_open(jobs.recording_id))::boolean as uncounted,
        recording_capture_slow_retry_at(jobs.id) as slow_retry_at
    from recording_jobs jobs
    join recording_pipelines pipelines on pipelines.recording_id = jobs.recording_id
    join episodes on episodes.id = jobs.episode_id
    where (jobs.state = 'leased' and jobs.lease_expires_at <= clock_timestamp())
       or (jobs.kind in ('render', 'transcription') and jobs.state in ('pending', 'leased') and
           (case when jobs.kind = 'transcription'
                then recording_transcription_source_expires_at(jobs.recording_id, pipelines.capture_completed_at, episodes.config_snapshot)
                else pipelines.capture_completed_at +
                    (recording_deferred_retention_seconds(episodes.config_snapshot) * interval '1 second')
            end) <= clock_timestamp())
       or (jobs.kind in ('render', 'transcription') and jobs.state in ('pending', 'leased') and
           coalesce((select max(history.retried_at) from recording_job_failure_history history where history.job_id = jobs.id), jobs.created_at) + sqlc.arg(maximum_render_seconds)::integer * interval '1 second' <= clock_timestamp())
       or (jobs.kind = 'capture' and jobs.state = 'pending' and pipelines.stop_requested_at is not null
           and not exists (
               select 1 from recording_completion_recoveries recovery
               where recovery.job_id = jobs.id and recovery.fencing_generation = jobs.fencing_generation
                 and recovery.source_expires_at > clock_timestamp()
                 and exists (select 1 from recording_bundles where recording_id = jobs.recording_id)
                 and recording_capture_finish_epoch(jobs.recording_id) is not null
           ))
    for update of jobs skip locked
), recovered as (
    update recording_jobs
    set state = case when (kind <> 'capture' and attempt_count >= attempt_limit) or expired.source_expired or expired.execution_deadline_reached or
            (expired.capture_stopped and (not expired.completion_only or (expired.completion_attempts >= 3 and not expired.uncounted))) then 'terminal_failure' else 'pending' end,
        -- A completion that waits out a fault of the API keeps its own retry time. The first loss is retried at once, each later one waits a minute longer.
        available_at = case when expired.prior_state = 'pending' and exists (
                select 1 from recording_capture_publication_failures failure where failure.job_id = expired.id and failure.attempt_count = recording_jobs.attempt_count
                    and failure.fencing_generation = recording_jobs.fencing_generation) then available_at
            else greatest(expired.slow_retry_at, now() + case when expired.uncounted then least((select count(*) from recording_capture_publication_failures failure where failure.job_id = expired.id), 10) else 0 end * interval '1 minute') end,
        lease_token = null, lease_owner = null, lease_expires_at = null,
        terminal_at = case when (kind <> 'capture' and attempt_count >= attempt_limit) or expired.source_expired or expired.execution_deadline_reached or
            (expired.capture_stopped and (not expired.completion_only or (expired.completion_attempts >= 3 and not expired.uncounted))) then now() else null end,
        error_code = case when expired.source_expired then 'recording_source_expired' when expired.execution_deadline_reached then 'render_deadline_exceeded'
            when expired.completion_only and expired.prior_state = 'leased' then 'capture_completion_expired'
            when expired.completion_only then coalesce(error_code, 'capture_completion_expired')
            when expired.capture_stopped then 'capture_stopped_before_completion' else coalesce(error_code, 'lease_expired') end,
        error_detail = case when expired.completion_only and expired.prior_state = 'leased' then 'stage=post_stop outcome=lease_expired error_class=unknown'
            when expired.completion_only then coalesce(error_detail, 'stage=post_stop outcome=unreported error_class=unknown')
            when expired.capture_stopped then coalesce(error_detail, case when attempt_count = 0 and not exists (
                select 1 from recording_job_attempt_authorities authority where authority.job_id = recording_jobs.id
            ) then 'stage=capture_start outcome=stopped_before_claim error_class=none'
            else 'stage=capture_stop outcome=unconfirmed error_class=unknown' end) else error_detail end,
        updated_at = now()
    from expired
    where recording_jobs.id = expired.id
      and recording_jobs.fencing_generation = expired.fencing_generation
      and (recording_jobs.kind <> 'transcription' or not expired.source_expired or
          recording_transcription_source_expires_at(recording_jobs.recording_id, expired.capture_completed_at, expired.config_snapshot) <= clock_timestamp())
    returning recording_jobs.id, tenant_id, episode_id, recording_id, kind, idempotency_key,
        payload_schema_version, state, priority, available_at, attempt_count,
        attempt_limit, lease_token, lease_owner, lease_expires_at, recording_jobs.fencing_generation,
        error_code, error_detail, terminal_at, updated_at, created_at, result_metadata
), expired_attempt_failure as (
    -- A lease that ran out never reached Fail, so the attempt would leave no failure row.
    insert into recording_job_attempt_failures (
        job_id, attempt_count, fencing_generation, kind, error_code, error_detail, lease_owner
    )
    select recovered.id, recovered.attempt_count, recovered.fencing_generation, recovered.kind,
        left(coalesce(recovered.error_code, 'lease_expired'), 128), left(coalesce(recovered.error_detail, ''), 2048),
        left(expired.prior_lease_owner, 256)
    from recovered
    join expired on expired.id = recovered.id
    where expired.prior_state = 'leased' and recovered.attempt_count > 0 and recovered.fencing_generation > 0
      and expired.prior_lease_owner is not null and expired.prior_lease_owner <> ''
    on conflict do nothing
), uncounted_attempt as (
    insert into recording_capture_publication_failures(job_id, attempt_count, fencing_generation)
    select recovered.id, recovered.attempt_count, recovered.fencing_generation from recovered
    join expired on expired.id = recovered.id
    where expired.uncounted
      and exists (select 1 from recording_job_attempt_authorities authority where authority.job_id = recovered.id
                  and authority.attempt_count = recovered.attempt_count and authority.fencing_generation = recovered.fencing_generation)
    on conflict do nothing
), pipeline as (
    update recording_pipelines
    set state = case when recovered.state = 'terminal_failure' then 'terminal_failure' else 'retryable_failure' end,
        updated_at = now()
    from recovered
    join expired on expired.id = recovered.id
    where recording_pipelines.recording_id = recovered.recording_id
      and recovered.kind <> 'transcription'
    returning recording_pipelines.recording_id, recovered.state as job_state, expired.uncounted
), recovered_transcription_allocation_cleanup as (
    insert into transcription_cleanup_jobs (
        id, tenant_id, recording_id, transcript_id, object_key, object_kind, due_at
    )
    select gen_random_uuid(), allocations.tenant_id, allocations.recording_id, null,
        allocations.object_key, 'recording_source', now()
    from recording_render_object_allocations allocations
    join recovered on recovered.id = allocations.render_job_id
        and recovered.attempt_count = allocations.attempt_count
        and recovered.fencing_generation = allocations.fencing_generation
    where recovered.kind = 'transcription'
      and allocations.purpose in ('transcription_manifest', 'transcription_audio')
      and allocations.state in ('allocated', 'committed')
      and not exists (
          select 1
          from recording_transcription_sources source
          where source.recording_id = allocations.recording_id
            and (
                source.manifest_allocation_id = allocations.id
                or exists (
                    select 1
                    from recording_transcription_source_chunks chunks
                    where chunks.recording_id = source.recording_id
                      and chunks.allocation_id = allocations.id
                )
            )
      )
    on conflict (recording_id, object_key) do nothing
    returning id
), reservation as (
    select recording_reservations.id, recording_reservations.participant_count, recording_reservations.input_bitrate_bps
    from pipeline
    join recording_pipelines on recording_pipelines.recording_id = pipeline.recording_id
    join recording_reservations on recording_reservations.id = recording_pipelines.reservation_id
    where (pipeline.job_state = 'terminal_failure'
           or pipeline.uncounted)
      and recording_reservations.state = 'reserved'
), capacity_release as (
    update recording_capacity
    set reserved_episodes = reserved_episodes - (select count(*) from reservation),
        reserved_participants = reserved_participants - coalesce((select sum(participant_count) from reservation), 0),
        reserved_input_bitrate_bps = reserved_input_bitrate_bps - coalesce((select sum(input_bitrate_bps) from reservation), 0),
        updated_at = now()
    where id = 1 and exists (select 1 from reservation)
    returning id
), reservation_release as (
    update recording_reservations
    set state = 'released', updated_at = now()
    where id in (select id from reservation)
      and exists (select 1 from capacity_release)
    returning id
)
select recovered.id, recovered.tenant_id, recovered.episode_id, recovered.recording_id, recovered.kind,
    recovered.idempotency_key, recovered.payload_schema_version, recovered.state, recovered.priority,
    recovered.available_at, recovered.attempt_count, recovered.attempt_limit, recovered.lease_token,
    recovered.lease_owner, recovered.lease_expires_at, recovered.fencing_generation, recovered.error_code,
    recovered.error_detail, recovered.terminal_at, recovered.updated_at, recovered.created_at,
    (recovered.state = 'pending' and exists (select 1 from expired where expired.id = recovered.id and expired.slow_retry_at is not null))::boolean as retries_slowly
from recovered cross join (select count(*) from reservation_release) released;

-- name: ListRecordingDeadLetters :many
select id, tenant_id, episode_id, recording_id, kind, idempotency_key,
    payload_schema_version, state, priority, available_at, attempt_count,
    attempt_limit, lease_token, lease_owner, lease_expires_at, fencing_generation,
    error_code, error_detail, terminal_at, updated_at, created_at, result_metadata
from recording_jobs
where tenant_id = sqlc.arg(tenant_id) and state = 'terminal_failure'
order by terminal_at desc, id desc
limit sqlc.arg(limit_count)::integer;

-- name: ExpireRecordingReservations :many
with expired_annotations as (
    delete from recording_screen_annotation_layers layer
    where (layer.tenant_id, layer.space_id, layer.episode_id, layer.recording_id, layer.capture_epoch, layer.layer_id) in (
        select layer.tenant_id, layer.space_id, layer.episode_id, layer.recording_id, layer.capture_epoch, layer.layer_id
        from recording_screen_annotation_layers layer
        join recording_jobs job
          on job.tenant_id = layer.tenant_id and job.recording_id = layer.recording_id and job.kind = 'capture'
        join episodes episode
          on episode.tenant_id = layer.tenant_id and episode.space_id = layer.space_id and episode.id = layer.episode_id
        where job.state = 'terminal_failure'
          and job.terminal_at + recording_deferred_retention_seconds(episode.config_snapshot) * interval '1 second' <= sqlc.arg(now)::timestamptz
        order by job.terminal_at, layer.recording_id, layer.capture_epoch, layer.layer_id
        limit 256
    )
), expired_presented_files as (
    delete from recording_presented_files presented
    where presented.recording_id in (
        select job.recording_id
        from recording_jobs job
        join episodes episode on episode.tenant_id = job.tenant_id and episode.id = job.episode_id
        where job.kind = 'capture' and job.state = 'terminal_failure'
          and job.terminal_at + recording_deferred_retention_seconds(episode.config_snapshot) * interval '1 second' <= sqlc.arg(now)::timestamptz
          and exists (select 1 from recording_presented_files kept where kept.recording_id = job.recording_id)
        order by job.terminal_at, job.recording_id
        limit 16
    )
), expired_moments as (
    delete from recording_moments saved
    where saved.recording_id in (
        select job.recording_id
        from recording_jobs job
        join episodes episode on episode.tenant_id = job.tenant_id and episode.id = job.episode_id
        where job.kind = 'capture' and job.state = 'terminal_failure'
          and job.terminal_at + recording_deferred_retention_seconds(episode.config_snapshot) * interval '1 second' <= sqlc.arg(now)::timestamptz
          and exists (select 1 from recording_moments kept where kept.recording_id = job.recording_id)
        order by job.terminal_at, job.recording_id
        limit 16
    )
), expired_preparations as (
    update recording_preparations
    set state = 'expired', revision = revision + 1, updated_at = sqlc.arg(now)::timestamptz
    where state = 'scheduled' and starts_at <= sqlc.arg(now)::timestamptz - interval '5 minutes'
), expired as (
    select recording_reservations.id, recording_reservations.recording_id,
        recording_reservations.participant_count, recording_reservations.input_bitrate_bps
    from recording_reservations
    join recording_pipelines on recording_pipelines.recording_id = recording_reservations.recording_id
    join recording_jobs on recording_jobs.recording_id = recording_reservations.recording_id
        and recording_jobs.kind = 'capture'
    join episodes on episodes.id = recording_reservations.episode_id
    where recording_reservations.state = 'reserved'
      -- A class waits for a recorder as long as it runs, and one whose end failed runs again. Only a finished end, or
      -- the reservation's own end, after which no claim could start it, gives the place back.
      and (recording_reservations.ends_at <= sqlc.arg(now) or episodes.status = 'ended')
      and recording_pipelines.state = 'reserved'
      and recording_jobs.state = 'pending'
      and recording_jobs.attempt_count = 0
    for update of recording_reservations, recording_jobs skip locked
), capacity_update as (
    update recording_capacity
    set reserved_episodes = reserved_episodes - (select count(*) from expired),
        reserved_participants = reserved_participants - coalesce((select sum(participant_count) from expired), 0),
        reserved_input_bitrate_bps = reserved_input_bitrate_bps - coalesce((select sum(input_bitrate_bps) from expired), 0),
        updated_at = now()
    where id = 1 and exists (select 1 from expired)
    returning id
), reservations as (
    update recording_reservations
    set state = 'expired', updated_at = now()
    where id in (select id from expired)
    returning id, tenant_id, space_id, episode_id, recording_id, idempotency_key,
        policy_snapshot_version, participant_count, max_duration_seconds, input_bitrate_bps, state,
        starts_at, ends_at, updated_at, created_at
), jobs as (
    update recording_jobs
    set state = 'terminal_failure', lease_token = null, lease_owner = null, lease_expires_at = null,
        error_code = 'capture_reservation_expired', terminal_at = now(), updated_at = now()
    from reservations
    where recording_jobs.recording_id = reservations.recording_id
      and recording_jobs.kind = 'capture'
      and recording_jobs.state = 'pending'
      and recording_jobs.attempt_count = 0
    returning recording_jobs.recording_id
), pipelines as (
    update recording_pipelines
    set state = 'terminal_failure', updated_at = now()
    from reservations
    join jobs on jobs.recording_id = reservations.recording_id
    cross join capacity_update
    where recording_pipelines.recording_id = reservations.recording_id
      and recording_pipelines.state in ('requested', 'reserved', 'retryable_failure')
    returning recording_pipelines.recording_id
), failure_candidates as (
    select reservations.tenant_id, reservations.space_id, reservations.episode_id,
        reservations.recording_id, start_operations.external_operation_id as start_operation_id
    from reservations
    join pipelines on pipelines.recording_id = reservations.recording_id
    join sync_recordings
      on sync_recordings.tenant_id = reservations.tenant_id
     and sync_recordings.space_id = reservations.space_id
     and sync_recordings.episode_id = reservations.episode_id
     and sync_recordings.recording_id = reservations.recording_id
     and sync_recordings.status = 'starting'
    join sync_external_operations start_operations
      on start_operations.tenant_id = sync_recordings.tenant_id
     and start_operations.space_id = sync_recordings.space_id
     and start_operations.episode_id = sync_recordings.episode_id
     and start_operations.external_operation_id = sync_recordings.start_external_operation_id
     and start_operations.operation_name = 'start_recording'
     and start_operations.recording_id = reservations.recording_id
     and start_operations.external_operation_id::text = reservations.idempotency_key
), failure_operations as (
    insert into sync_external_operations (
        tenant_id, space_id, episode_id, external_operation_id, request_key,
        request_fingerprint, operation_name, recording_id, payload, fence_active
    )
    select tenant_id, space_id, episode_id, gen_random_uuid(),
        'capture_expired_' || replace(recording_id::text, '-', ''),
        sha256(convert_to(
            'recording_capture_failed:' || recording_id::text || ':' ||
            start_operation_id::text || ':capture_reservation_expired',
            'UTF8'
        )),
        'recording_capture_failed', recording_id,
        jsonb_build_object(
            'recordingId', recording_id::text,
            'startOperationId', start_operation_id::text,
            'failureCode', 'capture_reservation_expired'
        ),
        false
    from failure_candidates
    on conflict (tenant_id, episode_id, operation_name, request_key) do nothing
    returning recording_id
)
select reservations.id, reservations.tenant_id, reservations.space_id, reservations.episode_id,
    reservations.recording_id, reservations.idempotency_key, reservations.policy_snapshot_version, reservations.participant_count,
    reservations.max_duration_seconds, reservations.input_bitrate_bps, reservations.state,
    reservations.starts_at, reservations.ends_at, reservations.updated_at, reservations.created_at
from reservations
join pipelines on pipelines.recording_id = reservations.recording_id
cross join (select count(*) from failure_operations) projected_failures;

-- name: GetRecordingArtifact :one
select recording_id, tenant_id, render_job_id, object_key, content_type,
    byte_size, checksum, duration_millis, committed_at, expires_at, created_at
from recording_artifacts
where tenant_id = sqlc.arg(tenant_id) and recording_id = sqlc.arg(recording_id);

-- name: AuthorizeRecordingArtifactReplay :one
select true
from recording_job_attempt_authorities authority
join recording_jobs on recording_jobs.id = authority.job_id
where recording_jobs.id = sqlc.arg(render_job_id)
  and recording_jobs.tenant_id = sqlc.arg(tenant_id)
  and recording_jobs.recording_id = sqlc.arg(recording_id)
  and recording_jobs.kind = 'render'
  and authority.kind = recording_jobs.kind
  and authority.attempt_count = sqlc.arg(attempt_count)
  and authority.fencing_generation = sqlc.arg(fencing_generation)
  and authority.capture_epoch = sqlc.arg(capture_epoch)
  and authority.envelope_digest = sqlc.arg(envelope_digest)
  and authority.lease_token = sqlc.arg(lease_token)
  and authority.lease_owner = sqlc.arg(lease_owner);

-- name: UpsertRecordingPoolHealth :one
insert into recording_pool_health (role, admission_open, ready_capacity, reason, observed_at)
values (sqlc.arg(role), sqlc.arg(admission_open), sqlc.arg(ready_capacity), sqlc.arg(reason), sqlc.arg(observed_at))
on conflict (role) do update set
    admission_open = excluded.admission_open,
    ready_capacity = excluded.ready_capacity,
    reason = excluded.reason,
    observed_at = excluded.observed_at,
    updated_at = now()
returning role, admission_open, ready_capacity, reason, observed_at, updated_at;

-- name: GetRecordingPoolHealth :one
select role, admission_open, ready_capacity, reason, observed_at, updated_at
from recording_pool_health
where role = sqlc.arg(role);

-- name: InsertRecordingBundle :one
with authorized as (
    select id
    from recording_jobs
    where id = sqlc.arg(capture_job_id)
      and tenant_id = sqlc.arg(tenant_id)
      and recording_id = sqlc.arg(recording_id)
      and kind = 'capture'
      and state = 'leased'
      and recording_jobs.attempt_count = sqlc.arg(attempt_count)
      and recording_jobs.fencing_generation = sqlc.arg(fencing_generation)
      and recording_jobs.lease_token = sqlc.arg(lease_token)
      and recording_jobs.lease_owner = sqlc.arg(lease_owner)
      and recording_jobs.lease_expires_at > now()
      and exists (
          select 1 from recording_job_attempt_authorities authority
          where authority.job_id = recording_jobs.id
            and authority.kind = recording_jobs.kind
            and authority.attempt_count = sqlc.arg(attempt_count)
            and authority.fencing_generation = sqlc.arg(fencing_generation)
            and authority.capture_epoch = sqlc.arg(capture_epoch)
            and authority.envelope_digest = sqlc.arg(envelope_digest)
            and authority.lease_token = sqlc.arg(lease_token)
            and authority.lease_owner = sqlc.arg(lease_owner)
      )
    for share of recording_jobs
)
insert into recording_bundles (
    id, tenant_id, recording_id, capture_job_id, sequence_number, fencing_generation,
    object_key, content_type, codec, layer, byte_size, checksum,
    monotonic_start_millis, monotonic_end_millis, media_start_millis, media_end_millis
)
select sqlc.arg(id), sqlc.arg(tenant_id), sqlc.arg(recording_id), sqlc.arg(capture_job_id),
    sqlc.arg(sequence_number), sqlc.arg(fencing_generation), sqlc.arg(object_key),
    sqlc.arg(content_type), sqlc.arg(codec), sqlc.narg(layer), sqlc.arg(byte_size), sqlc.arg(checksum),
    sqlc.arg(monotonic_start_millis), sqlc.arg(monotonic_end_millis),
    sqlc.arg(media_start_millis), sqlc.arg(media_end_millis)
from authorized
returning id, tenant_id, recording_id, capture_job_id, sequence_number, fencing_generation,
    object_key, content_type, codec, layer, byte_size, checksum,
    monotonic_start_millis, monotonic_end_millis, media_start_millis, media_end_millis, created_at;

-- name: CommitRecordingArtifact :one
with authorized as (
    select recording_jobs.id, recording_jobs.recording_id, recording_jobs.tenant_id,
        recording_pipelines.capture_completed_at, episodes.config_snapshot
    from recording_jobs
    join recording_pipelines on recording_pipelines.recording_id = recording_jobs.recording_id
    join recording_reservations on recording_reservations.id = recording_pipelines.reservation_id
        and recording_reservations.recording_id = recording_jobs.recording_id
        and recording_reservations.tenant_id = recording_jobs.tenant_id
    join recordings on recordings.id = recording_jobs.recording_id
        and recordings.tenant_id = recording_jobs.tenant_id
        and recordings.space_id = recording_reservations.space_id
        and recordings.episode_id = recording_reservations.episode_id
    join episodes on episodes.id = recordings.episode_id
    where recording_jobs.id = sqlc.arg(render_job_id)
      and recording_jobs.tenant_id = sqlc.arg(tenant_id)
      and recording_jobs.recording_id = sqlc.arg(recording_id)
      and recording_jobs.kind = 'render'
      and recording_jobs.state = 'leased'
      and recording_jobs.attempt_count = sqlc.arg(attempt_count)
      and recording_jobs.fencing_generation = sqlc.arg(fencing_generation)
      and recording_jobs.lease_token = sqlc.arg(lease_token)
      and recording_jobs.lease_owner = sqlc.arg(lease_owner)
      and recording_jobs.lease_expires_at > now()
      and exists (
          select 1 from recording_job_attempt_authorities authority
          where authority.job_id = recording_jobs.id
            and authority.kind = recording_jobs.kind
            and authority.attempt_count = sqlc.arg(attempt_count)
            and authority.fencing_generation = sqlc.arg(fencing_generation)
            and authority.capture_epoch = sqlc.arg(capture_epoch)
            and authority.envelope_digest = sqlc.arg(envelope_digest)
            and authority.lease_token = sqlc.arg(lease_token)
            and authority.lease_owner = sqlc.arg(lease_owner)
      )
      and recording_pipelines.state = 'rendering'
      and recording_pipelines.capture_completed_at +
          (recording_deferred_retention_seconds(episodes.config_snapshot) * interval '1 second') > clock_timestamp()
      and recordings.status in ('pending', 'processing')
    for update of recordings
), artifact as (
    insert into recording_artifacts (
        recording_id, tenant_id, render_job_id, object_key, content_type,
        byte_size, checksum, duration_millis, committed_at, expires_at
    )
    select authorized.recording_id, authorized.tenant_id, authorized.id,
        sqlc.arg(object_key), sqlc.arg(content_type), sqlc.arg(byte_size),
        sqlc.arg(checksum), sqlc.arg(duration_millis), now(),
        authorized.capture_completed_at +
            (recording_deferred_retention_seconds(authorized.config_snapshot) * interval '1 second')
    from authorized
    on conflict (recording_id) do nothing
    returning recording_id, tenant_id, render_job_id, object_key, content_type,
        byte_size, checksum, duration_millis, committed_at, expires_at, created_at
), artifact_cleanup as (
    insert into transcription_cleanup_jobs (
        id, tenant_id, recording_id, transcript_id, object_key, object_kind, due_at
    )
    select gen_random_uuid(), artifact.tenant_id, artifact.recording_id, null,
        artifact.object_key, 'recording_source', artifact.expires_at
    from artifact
    on conflict (recording_id, object_key) do update set
        due_at = least(transcription_cleanup_jobs.due_at, excluded.due_at),
        updated_at = now()
    returning id
), completed as (
    update recording_jobs
    set state = 'succeeded', lease_token = null, lease_owner = null, lease_expires_at = null,
        terminal_at = now(), updated_at = now()
    from artifact
    where recording_jobs.id = artifact.render_job_id
    returning recording_jobs.recording_id
), public_recording as (
    update recordings
    set status = 'completed',
        storage_provider = 'r2',
        storage_key = artifact.object_key,
        storage_content_type = artifact.content_type,
        storage_size = artifact.byte_size,
        storage_checksum = artifact.checksum,
        duration_millis = artifact.duration_millis,
        completed_at = artifact.committed_at,
        updated_at = now()
    from artifact
    join completed on completed.recording_id = artifact.recording_id
    where recordings.id = artifact.recording_id
      and recordings.tenant_id = artifact.tenant_id
    returning recordings.id
), pipeline as (
    update recording_pipelines
    set state = 'committed', committed_at = now(), updated_at = now()
    from public_recording
    where recording_pipelines.recording_id = public_recording.id
    returning recording_pipelines.recording_id
)
select artifact.recording_id, artifact.tenant_id, artifact.render_job_id,
    artifact.object_key, artifact.content_type, artifact.byte_size, artifact.checksum,
    artifact.duration_millis, artifact.committed_at, artifact.created_at
from artifact
join pipeline on pipeline.recording_id = artifact.recording_id
cross join (select count(*) from artifact_cleanup) cleanup;

-- name: ListRecordingJobsForReconciliation :many
select id, tenant_id, episode_id, recording_id, kind, idempotency_key,
    payload_schema_version, state, priority, available_at, attempt_count,
    attempt_limit, lease_token, lease_owner, lease_expires_at, fencing_generation,
    error_code, error_detail, terminal_at, updated_at, created_at, result_metadata
from recording_jobs
where (state = 'leased' and lease_expires_at <= now())
   or (state = 'pending' and available_at < sqlc.arg(stale_before))
   or (state = 'terminal_failure' and terminal_at < sqlc.arg(terminal_before))
order by updated_at, id
limit sqlc.arg(limit_count)::integer;
-- name: GetRecordingCaptureJobEnvelope :one
select envelope_bytes, envelope_digest
from recording_job_attempt_authorities
where job_id = sqlc.arg(job_id) and kind = 'capture'
order by attempt_count, fencing_generation
limit 1;

-- name: GetRecordingCaptureAttemptEnvelope :one
select envelope_bytes, envelope_digest
from recording_job_attempt_authorities
where job_id = sqlc.arg(job_id) and kind = 'capture' and envelope_digest = sqlc.arg(envelope_digest)
limit 1;

-- name: DrainCaptureStopPublications :exec
select recording_drain_capture_stop_publications(sqlc.arg(observed_at)::timestamptz, 100);

-- name: GetCaptureCapacity :one
-- Captures run on the recorder pool and on the workers beside the Chalk SFU nodes. Held slots count both, so the total does too.
select coalesce(sum(ready_capacity), 0)::integer as slots_total, max(observed_at)::timestamptz as observed_at
from (
    select ready_capacity, observed_at from recording_pool_health where role = 'capture'
    union all
    select ready_capacity, observed_at
    from recording_colocated_capture_workers
    where state = 'active' and ready and admission_open
      and observed_at > clock_timestamp() - interval '2 minutes'
) as capacity;

-- name: ListHeldCaptureSlots :many
select
    job.id,
    job.tenant_id,
    job.recording_id,
    job.episode_id,
    job.lease_expires_at,
    coalesce(
        (select max(authority.issued_at)
         from recording_job_attempt_authorities authority
         where authority.job_id = job.id and authority.attempt_count = job.attempt_count),
        job.updated_at
    )::timestamptz as claimed_at
from recording_jobs job
where job.kind = 'capture' and job.state = 'leased'
order by claimed_at, job.id
limit sqlc.arg(row_limit);

-- name: InsertRecordingClaimedEvent :exec
-- The claim lag is the time the capture waited, from becoming available to this claim. The event
-- joins the Recording's start journey, so a slow start reads off the Episode's own timeline.
insert into observability_journey_events (
    event_id, journey_id, sequence, occurred_at, name, phase, state,
    origin_kind, first_observed_layer, upstream_visibility, parent_event_id, trace_id, span_id, attributes
)
select gen_random_uuid(), coalesce(start_operation.journey_id, job.recording_id),
    coalesce((select max(sequence) + 1 from observability_journey_events
              where journey_id = coalesce(start_operation.journey_id, job.recording_id)), 0),
    now(), 'recording.claimed', 'capture_claim', 'succeeded', 'server', 'api', 'visible',
    start_operation.parent_journey_event_id, sqlc.narg(trace_id), sqlc.narg(span_id),
    jsonb_build_object('recording_id', job.recording_id, 'job_id', job.id, 'attempt_count', job.attempt_count,
        'claim_lag_ms', greatest(0, floor(extract(epoch from (clock_timestamp() - job.available_at)) * 1000))::bigint,
        'placement', case when exists (select 1 from recording_colocated_capture_workers node
                                       where node.worker_id::text = sqlc.arg(lease_owner)::text)
                          then 'colocated' else 'fleet' end)
from recording_jobs job
left join sync_recordings recording on recording.recording_id = job.recording_id and recording.tenant_id = job.tenant_id
left join sync_external_operations start_operation on start_operation.external_operation_id = recording.start_external_operation_id
    and start_operation.tenant_id = job.tenant_id and start_operation.episode_id = job.episode_id
    and start_operation.recording_id = job.recording_id and start_operation.operation_name = 'start_recording'
where job.id = sqlc.arg(job_id) and job.kind = 'capture';
