defmodule ChalkSync.AgentCards.RetentionSQL do
  @moduledoc false

  def delete_private_messages, do: delete_rows("sync_agent_private_messages")
  def delete_card_responses, do: delete_rows("sync_agent_card_responses")
  def delete_cards, do: delete_rows("sync_agent_cards")

  # Starts from the agent rows that are left, which are few, and not from every Episode cleaned so far.
  def cleaned_episodes do
    """
    with leftover as materialized (
      select tenant_id, episode_id from sync_agent_cards
      union
      select tenant_id, episode_id from sync_agent_private_messages
    )
    select control.tenant_id, control.space_id, control.episode_id
    from leftover
    join sync_episode_control control on control.tenant_id = leftover.tenant_id and control.episode_id = leftover.episode_id
    join episodes episode on episode.tenant_id = control.tenant_id and episode.space_id = control.space_id and episode.id = control.episode_id
    where control.retention_cleaned_at is not null
      and episode.ended_at < $1
    order by control.retention_cleaned_at, control.tenant_id, control.episode_id
    limit $2
    for update of control skip locked
    """
  end

  defp delete_rows(table) do
    """
    with batch as (
      select ctid from #{table}
      where tenant_id = $1 and episode_id = $2
      limit 500
    ), deleted as (
      delete from #{table}
      where ctid in (select ctid from batch)
      returning pg_column_size(#{table})::bigint as encoded_bytes
    )
    select count(*)::bigint, coalesce(sum(encoded_bytes), 0)::bigint from deleted
    """
  end
end
