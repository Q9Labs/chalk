defmodule ChalkSync.AgentCards.RetentionSQL do
  @moduledoc false

  def delete_private_messages, do: delete_rows("sync_agent_private_messages")
  def delete_card_responses, do: delete_rows("sync_agent_card_responses")
  def delete_cards, do: delete_rows("sync_agent_cards")

  defp delete_rows(table) do
    """
    with deleted as (
      delete from #{table}
      where tenant_id = $1 and episode_id = $2
      returning pg_column_size(#{table})::bigint as encoded_bytes
    )
    select count(*)::bigint, coalesce(sum(encoded_bytes), 0)::bigint from deleted
    """
  end
end
