defmodule ChalkSync.AgentCards.RetentionSQL do
  @moduledoc false

  def delete_private_messages, do: delete_rows("sync_agent_private_messages")
  def delete_card_responses, do: delete_rows("sync_agent_card_responses")
  def delete_cards, do: delete_rows("sync_agent_cards")

  def cleaned_episodes do
    """
    select control.tenant_id, control.space_id, control.episode_id
    from sync_episode_control control
    join episodes episode on episode.tenant_id = control.tenant_id and episode.space_id = control.space_id and episode.id = control.episode_id
    where control.retention_cleaned_at is not null
      and episode.ended_at < $1
      and (
        exists (select 1 from sync_agent_cards agent_row where agent_row.tenant_id = control.tenant_id and agent_row.episode_id = control.episode_id)
        or exists (select 1 from sync_agent_private_messages agent_row where agent_row.tenant_id = control.tenant_id and agent_row.episode_id = control.episode_id)
      )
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
