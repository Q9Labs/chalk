defmodule ChalkSync.Retention.CandidateSQL do
  @moduledoc """
  Which Episodes retention may clean next, and how far behind it is.
  """

  # Every Episode there ever was has a cleaned control row, and only the last week's are not cleaned yet. Both reads
  # below start from those through sync_episode_control_retention_pending_idx, so neither slows down as calls add up.
  # Materialized, because the planner otherwise walks every ended Episode in ended_at order.
  @uncleaned """
  with uncleaned as materialized (
    select tenant_id, space_id, episode_id
    from sync_episode_control
    where retention_cleaned_at is null
  )
  """

  def claim_eligible_episodes do
    """
    #{@uncleaned}
    select
      control.tenant_id,
      control.space_id,
      control.episode_id,
      episode.config_snapshot,
      episode.deadline_at,
      episode.deadline_generation,
      control.initial_deadline_at_ms,
      control.initial_deadline_generation,
      array_remove(array[
        episode.created_at,
        episode.started_at,
        (select min(request.created_at)
         from episode_create_requests request
         where request.tenant_id = control.tenant_id
           and request.space_id = control.space_id
           and request.episode_id = control.episode_id)
      ], null) as deadline_anchors,
      control.control_revision,
      control.folded_state,
      control.state_schema_version,
      control.state_digest,
      control.participant_event_count,
      control.participant_event_bytes,
      control.lifecycle_event_count,
      control.lifecycle_event_bytes,
      control.lifecycle_intent_count,
      control.lifecycle_intent_bytes,
      control.receipt_count,
      control.receipt_bytes
    from uncleaned
    join episodes episode
      on episode.tenant_id = uncleaned.tenant_id
      and episode.space_id = uncleaned.space_id
      and episode.id = uncleaned.episode_id
    join sync_episode_control control
      on control.tenant_id = uncleaned.tenant_id
      and control.space_id = uncleaned.space_id
      and control.episode_id = uncleaned.episode_id
    where episode.status = 'ended'
      and episode.ended_at <= $1
      and control.retention_cleaned_at is null
      and not exists (
        select 1
        from sync_lifecycle_intents intent
        where intent.tenant_id = control.tenant_id
          and intent.episode_id = control.episode_id
          and intent.status = 'pending'
      )
      and not exists (
        select 1 from sync_external_operations operation
        where operation.tenant_id = control.tenant_id
          and operation.episode_id = control.episode_id
          and operation.status = 'pending'
      )
      and not exists (
        select 1 from sync_admission_requests admission
        where admission.tenant_id = control.tenant_id
          and admission.episode_id = control.episode_id
          and admission.status = 'pending'
      )
      and not exists (
        select 1 from sync_recordings recording
        where recording.tenant_id = control.tenant_id
          and recording.episode_id = control.episode_id
          and recording.status in ('starting', 'recording', 'stopping')
      )
      and not exists (
        select 1 from sync_screen_share_leases lease
        where lease.tenant_id = control.tenant_id
          and lease.episode_id = control.episode_id
          and lease.hard_expires_at > $2
      )
      and not exists (
        select 1 from sync_publication_fences fence
        where fence.tenant_id = control.tenant_id
          and fence.episode_id = control.episode_id
          and fence.expires_at > $2
      )
      and not exists (
        select 1 from sync_publication_grant_reservations reservation
        where reservation.tenant_id = control.tenant_id
          and reservation.episode_id = control.episode_id
          and reservation.status in ('pending', 'ambiguous')
      )
      and not exists (
        select 1 from sync_whiteboard_files file
        where file.tenant_id = control.tenant_id
          and file.episode_id = control.episode_id
      )
      and not exists (
        select 1 from sync_chat_attachments attachment
        where attachment.tenant_id = control.tenant_id
          and attachment.episode_id = control.episode_id
      )
      and (
        not exists (
          select 1
          from sync_chat_messages candidate_message
          where candidate_message.tenant_id = control.tenant_id
            and candidate_message.space_id = control.space_id
            and candidate_message.episode_id = control.episode_id
        )
        or exists (
          select 1
          from sync_chat_streams stream
          cross join lateral (
            select
              min(candidate_message.sequence) as first_sequence,
              max(candidate_message.sequence) as last_sequence,
              count(*)::bigint as message_count
            from sync_chat_messages candidate_message
            where candidate_message.tenant_id = control.tenant_id
              and candidate_message.space_id = control.space_id
              and candidate_message.episode_id = control.episode_id
          ) candidate_messages
          where stream.tenant_id = control.tenant_id
            and stream.space_id = control.space_id
            and stream.retained_floor_sequence = candidate_messages.first_sequence
            and candidate_messages.last_sequence <= stream.head_sequence
            and not exists (
              select 1
              from sync_chat_messages other_message
              where other_message.tenant_id = control.tenant_id
                and other_message.space_id = control.space_id
                and other_message.episode_id <> control.episode_id
                and other_message.sequence < candidate_messages.last_sequence
            )
            and candidate_messages.message_count =
              candidate_messages.last_sequence - candidate_messages.first_sequence + 1
        )
      )
      and control.episode_id <> all($4::uuid[])
    order by episode.ended_at, control.tenant_id, control.episode_id
    limit $3
    for update of control skip locked
    """
  end

  @doc "How long the oldest Episode that is past the cutoff has waited to be cleaned; 0 when none is waiting."
  def cleanup_lag do
    """
    #{@uncleaned}
    select coalesce((extract(epoch from ($1::timestamptz - min(episode.ended_at))) * 1000)::bigint, 0)
    from uncleaned
    join episodes episode
      on episode.tenant_id = uncleaned.tenant_id
      and episode.space_id = uncleaned.space_id
      and episode.id = uncleaned.episode_id
    where episode.status = 'ended'
      and episode.ended_at <= $1
    """
  end
end
