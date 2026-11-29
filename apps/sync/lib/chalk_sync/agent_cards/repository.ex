defmodule ChalkSync.AgentCards.Repository do
  @moduledoc "Postgres authority for agent cards and their responses."

  alias ChalkSync.AgentCards.Repository.{Respond, Send}
  alias ChalkSync.Database
  alias ChalkSync.Database.TransactionSettings
  alias ChalkSync.Stateholder.Identity
  alias ChalkSync.UUID

  @timeout TransactionSettings.transaction_timeout_ms()

  def snapshot(identity) do
    Database.guard(
      fn ->
        connection = Database.connection(identity.episode)
        params = episode_params(identity) ++ [UUID.dump!(identity.participant_id)]

        with {:ok, %{rows: cards}} <-
               Postgrex.query(connection, snapshot_cards_sql(), params, timeout: 1_000),
             {:ok, %{rows: responses}} <-
               Postgrex.query(connection, snapshot_responses_sql(), params, timeout: 1_000) do
          {:ok,
           %{
             "type" => "agent_cards_snapshot",
             "cards" => Enum.map(cards, fn [payload] -> payload end),
             "responses" => Enum.map(responses, fn [payload] -> payload end)
           }}
        else
          _ -> {:retryable, :dependency_unavailable}
        end
      end,
      {:retryable, :dependency_unavailable}
    )
  end

  def read_card(identity_or_episode, card_id) do
    episode = Map.get(identity_or_episode, :episode, identity_or_episode)

    Database.guard(
      fn ->
        params = [UUID.dump!(episode.tenant_id), UUID.dump!(episode.episode_id), card_id]

        case Postgrex.query(Database.connection(episode), card_sql(), params, timeout: 1_000) do
          {:ok, %{rows: [[payload]]}} -> {:ok, payload}
          {:ok, %{rows: []}} -> {:error, :card_not_found}
          _ -> {:retryable, :dependency_unavailable}
        end
      end,
      {:retryable, :dependency_unavailable}
    )
  end

  def read_response(episode, card_id, revision, responder_id) do
    Database.guard(
      fn ->
        params = [
          UUID.dump!(episode.tenant_id),
          UUID.dump!(episode.episode_id),
          card_id,
          revision,
          UUID.dump!(responder_id)
        ]

        case Postgrex.query(Database.connection(episode), response_sql(), params, timeout: 1_000) do
          {:ok, %{rows: [[payload, sender]]}} ->
            {:ok, %{response: payload, sender_participant_id: UUID.load!(sender)}}

          {:ok, %{rows: []}} ->
            {:error, :card_not_found}

          _ ->
            {:retryable, :dependency_unavailable}
        end
      end,
      {:retryable, :dependency_unavailable}
    )
  end

  def send_card(%Identity{} = identity, input) do
    transact(identity, &Send.run(&1, identity, input), "chalk sync agent card send")
  end

  def respond(%Identity{} = identity, input) do
    transact(identity, &Respond.run(&1, identity, input), "chalk sync agent card response")
  end

  defp transact(identity, work, comment) do
    result =
      Postgrex.transaction(
        Database.connection(identity.episode),
        fn connection ->
          Postgrex.query!(connection, TransactionSettings.sql(:default), [])
          work.(connection)
        end,
        timeout: @timeout,
        commit_comment: comment
      )

    transaction_result(result)
  rescue
    _ -> {:error, :dependency_unavailable}
  catch
    :exit, _ -> {:error, :dependency_unavailable}
  end

  defp episode_params(identity),
    do: [UUID.dump!(identity.episode.tenant_id), UUID.dump!(identity.episode.episode_id)]

  defp transaction_result({:ok, result}), do: {:ok, result}
  defp transaction_result({:error, {:error, reason}}), do: {:error, reason}
  defp transaction_result({:error, _reason}), do: {:error, :dependency_unavailable}

  defp snapshot_cards_sql do
    "select payload from sync_agent_cards where tenant_id=$1 and episode_id=$2 and (sender_participant_id=$3 or audience is null or $3 = any(audience)) order by updated_at, card_id"
  end

  defp snapshot_responses_sql do
    "select jsonb_build_object('card_id',r.card_id,'revision',r.revision,'responder_participant_id',r.responder_participant_id,'action_id',r.action_id,'values',r.values,'created_at',to_char(r.created_at at time zone 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) from sync_agent_card_responses r join sync_agent_cards c on c.tenant_id=r.tenant_id and c.episode_id=r.episode_id and c.card_id=r.card_id where r.tenant_id=$1 and r.episode_id=$2 and r.revision=c.revision and (c.sender_participant_id=$3 or r.responder_participant_id=$3) and (c.sender_participant_id=$3 or c.audience is null or $3 = any(c.audience)) order by r.created_at, r.card_id"
  end

  defp card_sql,
    do: "select payload from sync_agent_cards where tenant_id=$1 and episode_id=$2 and card_id=$3"

  defp response_sql do
    "select jsonb_build_object('card_id',r.card_id,'revision',r.revision,'responder_participant_id',r.responder_participant_id,'action_id',r.action_id,'values',r.values,'created_at',to_char(r.created_at at time zone 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')), c.sender_participant_id from sync_agent_card_responses r join sync_agent_cards c on c.tenant_id=r.tenant_id and c.episode_id=r.episode_id and c.card_id=r.card_id where r.tenant_id=$1 and r.episode_id=$2 and r.card_id=$3 and r.revision=$4 and r.responder_participant_id=$5"
  end
end
