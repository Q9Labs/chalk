defmodule ChalkSync.AgentCards.Repository do
  @moduledoc "Postgres authority for agent cards and their responses."

  alias ChalkSync.AgentCards.Repository.{Private, Respond, Send}
  alias ChalkSync.AgentCards.Repository.Shared
  alias ChalkSync.Database
  alias ChalkSync.Database.TransactionSettings
  alias ChalkSync.Stateholder.Identity
  alias ChalkSync.UUID

  @timeout TransactionSettings.transaction_timeout_ms()
  @snapshot_bytes 960_000

  def snapshot(identity) do
    Database.guard(
      fn ->
        connection = Database.connection(identity.episode, 1)
        params = episode_params(identity) ++ [UUID.dump!(identity.participant_id)]

        with {:ok, %{rows: cards}} <-
               Postgrex.query(connection, snapshot_cards_sql(), Enum.take(params, 2),
                 timeout: 1_000
               ),
             {:ok, %{rows: responses}} <-
               Postgrex.query(connection, snapshot_responses_sql(), params, timeout: 1_000),
             {:ok, %{rows: private_messages}} <-
               Postgrex.query(connection, snapshot_private_sql(), params, timeout: 1_000) do
          {:ok,
           fit(%{
             "type" => "agents_snapshot",
             "cards" =>
               Enum.flat_map(cards, fn [payload, _card_id, _revision, sender] ->
                 if visible_card?(payload, UUID.load!(sender), identity.participant_id) do
                   [Map.put(payload, "sender_participant_id", UUID.load!(sender))]
                 else
                   []
                 end
               end),
             "_card_revisions" =>
               Map.new(cards, fn [_payload, card_id, revision, _sender] -> {card_id, revision} end),
             "responses" => Enum.map(responses, fn [payload] -> payload end),
             "private_messages" => Enum.map(private_messages, &private_message_row/1)
           })}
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

        case Postgrex.query(Database.connection(episode, 1), card_sql(), params, timeout: 1_000) do
          {:ok, %{rows: [[payload, sender]]}} ->
            {:ok, Map.put(payload, "sender_participant_id", UUID.load!(sender))}

          {:ok, %{rows: []}} ->
            {:error, :card_not_found}

          _ ->
            {:retryable, :dependency_unavailable}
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

        case Postgrex.query(Database.connection(episode, 1), response_sql(), params,
               timeout: 1_000
             ) do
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

  def send_private(%Identity{} = identity, input) do
    transact(identity, &Private.run(&1, identity, input), "chalk sync agent private message")
  end

  def read_private_message(episode, message_id) do
    Database.guard(
      fn ->
        params = [
          UUID.dump!(episode.tenant_id),
          UUID.dump!(episode.episode_id),
          UUID.dump!(message_id)
        ]

        case Postgrex.query(Database.connection(episode, 1), private_message_sql(), params,
               timeout: 1_000
             ) do
          {:ok, %{rows: [row]}} -> {:ok, private_message_row(row)}
          {:ok, %{rows: []}} -> {:error, :not_found}
          _ -> {:retryable, :dependency_unavailable}
        end
      end,
      {:retryable, :dependency_unavailable}
    )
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

  # Clients reject frames over 1 MiB, so an oversized snapshot would fail every reconnect. Cards alone stay under the
  # budget (64 cards of at most 12 KiB), so the oldest responses and then the oldest private messages give way first.
  defp fit(snapshot) do
    cond do
      byte_size(JSON.encode!(snapshot)) <= @snapshot_bytes ->
        snapshot

      snapshot["responses"] != [] ->
        fit(Map.update!(snapshot, "responses", &Enum.take(&1, div(length(&1), 2))))

      snapshot["private_messages"] != [] ->
        fit(Map.update!(snapshot, "private_messages", &Enum.drop(&1, div(length(&1) + 1, 2))))

      true ->
        snapshot
    end
  end

  defp episode_params(identity),
    do: [UUID.dump!(identity.episode.tenant_id), UUID.dump!(identity.episode.episode_id)]

  defp transaction_result({:ok, result}), do: {:ok, result}
  defp transaction_result({:error, {:error, reason}}), do: {:error, reason}
  defp transaction_result({:error, _reason}), do: {:error, :dependency_unavailable}

  defp snapshot_cards_sql do
    "select payload,card_id,revision,sender_participant_id from sync_agent_cards where tenant_id=$1 and episode_id=$2 order by updated_at, card_id"
  end

  defp visible_card?(payload, sender, participant_id) do
    sender == participant_id or is_nil(payload["audience"]) or
      participant_id in (payload["audience"] || [])
  end

  defp snapshot_responses_sql do
    "select jsonb_build_object('card_id',r.card_id,'revision',r.revision,'responder_participant_id',r.responder_participant_id,'action_id',r.action_id,'values',r.values,'created_at',to_char(r.created_at at time zone 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) from sync_agent_cards c cross join lateral (select * from sync_agent_card_responses recent where recent.tenant_id=c.tenant_id and recent.episode_id=c.episode_id and recent.card_id=c.card_id and recent.revision=c.revision and (c.sender_participant_id=$3 or recent.responder_participant_id=$3) order by recent.created_at desc, recent.responder_participant_id desc limit 200) r where c.tenant_id=$1 and c.episode_id=$2 and (c.sender_participant_id=$3 or c.audience is null or $3 = any(c.audience)) order by r.created_at desc, r.card_id, r.responder_participant_id"
  end

  defp snapshot_private_sql do
    "select message_id,client_message_id,from_participant_id,to_participant_id,display_name,text,created_at from (select * from sync_agent_private_messages where tenant_id=$1 and episode_id=$2 and (from_participant_id=$3 or to_participant_id=$3) order by created_at desc, message_id desc limit 200) recent order by created_at, message_id"
  end

  defp private_message_sql do
    "select message_id,client_message_id,from_participant_id,to_participant_id,display_name,text,created_at from sync_agent_private_messages where tenant_id=$1 and episode_id=$2 and message_id=$3"
  end

  defp private_message_row([id, client, from, to, display, text, at]) do
    %{
      "message_id" => UUID.load!(id),
      "client_message_id" => UUID.load!(client),
      "from_participant_id" => UUID.load!(from),
      "to_participant_id" => UUID.load!(to),
      "display_name" => display,
      "text" => text,
      "created_at" => Shared.iso(at)
    }
  end

  defp card_sql,
    do:
      "select payload,sender_participant_id from sync_agent_cards where tenant_id=$1 and episode_id=$2 and card_id=$3"

  defp response_sql do
    "select jsonb_build_object('card_id',r.card_id,'revision',r.revision,'responder_participant_id',r.responder_participant_id,'action_id',r.action_id,'values',r.values,'created_at',to_char(r.created_at at time zone 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')), c.sender_participant_id from sync_agent_card_responses r join sync_agent_cards c on c.tenant_id=r.tenant_id and c.episode_id=r.episode_id and c.card_id=r.card_id where r.tenant_id=$1 and r.episode_id=$2 and r.card_id=$3 and r.revision=$4 and r.responder_participant_id=$5"
  end
end
