defmodule ChalkSync.Stateholder.Postgres.SQL.Recovery do
  @moduledoc false

  # One snapshot read of the Episode's control row and its status. A missing row on
  # either side leaves the status null, which the reader reports as not found.
  def read_control_and_status do
    """
    select
      c.control_revision,
      c.folded_state,
      c.state_schema_version,
      c.state_digest,
      e.status
    from sync_episode_control c
    left join episodes e
      on e.tenant_id = c.tenant_id and e.space_id = c.space_id and e.id = c.episode_id
    where c.tenant_id = $1 and c.space_id = $2 and c.episode_id = $3
    """
  end

  def head_unchanged do
    """
    select exists (
      select 1
      from sync_episode_control c
      join episodes e
        on e.tenant_id = c.tenant_id and e.space_id = c.space_id and e.id = c.episode_id
      where c.tenant_id = $1 and c.space_id = $2 and c.episode_id = $3
        and e.status = 'active'
        and c.control_revision = $4
        and c.state_schema_version = $5
        and c.state_digest = $6
    )
    """
  end

  def read_participant_status do
    """
    select generation, status, last_left_reason, joined_at
    from participants
    where tenant_id = $1 and space_id = $2 and episode_id = $3 and id = $4
    """
  end

  def read_admission_intent do
    """
    select i.status, s.state, s.expires_at > now()
    from sync_lifecycle_intents i
    left join participant_join_seats s
      on s.participant_id = i.participant_id and s.generation = i.participant_generation
    where i.tenant_id = $1
      and i.space_id = $2
      and i.episode_id = $3
      and i.participant_id = $4
      and i.lifecycle_intent_id = $5
      and i.participant_generation = (
        select generation
        from participants
        where tenant_id = $1 and space_id = $2 and episode_id = $3 and id = $4
      )
      and intent_name = 'participant_joined'
    """
  end

  def read_cursor_digest do
    """
    select resulting_state_digest
    from sync_control_events
    where tenant_id = $1 and episode_id = $2 and revision = $3
    """
  end

  def replay_summary do
    """
    select count(*), coalesce(sum(encoded_bytes), 0)
    from sync_control_events
    where tenant_id = $1
      and episode_id = $2
      and revision > $3
      and revision <= $4
    """
  end

  def read_recovery_page do
    """
    with candidates as (
      select
        event_id,
        base_revision,
        revision,
        event_name,
        payload,
        actor_participant_id,
        command_id,
        lifecycle_intent_id,
        external_operation_id,
        event_schema_version,
        resulting_state_digest,
        encoded_bytes,
        sum(encoded_bytes) over (order by revision) as running_encoded_bytes
      from sync_control_events
      where tenant_id = $1
        and episode_id = $2
        and revision > $3
        and revision <= $4
      order by revision
      limit 128
    )
    select
      event_id,
      base_revision,
      revision,
      event_name,
      payload,
      actor_participant_id,
      command_id,
      lifecycle_intent_id,
      external_operation_id,
      event_schema_version,
      resulting_state_digest,
      encoded_bytes
    from candidates
    where running_encoded_bytes <= 261120
    order by revision
    """
  end
end
