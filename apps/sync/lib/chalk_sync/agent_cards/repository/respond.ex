defmodule ChalkSync.AgentCards.Repository.Respond do
  @moduledoc false

  alias ChalkSync.AgentCards.Fanout
  alias ChalkSync.AgentCards.Repository.Shared
  alias ChalkSync.AgentCards.Validation
  alias ChalkSync.Stateholder.Identity
  alias ChalkSync.UUID

  def run(connection, %Identity{} = identity, input) do
    with :ok <- Shared.lock_active_episode(connection, identity),
         :ok <- Shared.active_participant(connection, identity),
         {:ok, card, response_count} <- lock_card(connection, identity, input["card_id"]),
         :ok <- response_rules(card, identity, input),
         {:ok, response} <- insert_response(connection, identity, input, response_count) do
      Fanout.notify_response(connection, identity.episode, response)
      %{response: response, sender_participant_id: card["sender_participant_id"]}
    else
      {:error, reason} -> Shared.rollback_error(connection, reason)
    end
  end

  defp lock_card(connection, identity, card_id) do
    rows =
      Postgrex.query!(
        connection,
        "select payload,c.sender_participant_id,(select count(*) from sync_agent_card_responses r where r.tenant_id=c.tenant_id and r.episode_id=c.episode_id and r.card_id=c.card_id) from sync_agent_cards c where tenant_id=$1 and episode_id=$2 and card_id=$3 for update of c",
        Shared.episode_params(identity) ++ [card_id]
      ).rows

    case rows do
      [[payload, sender, response_count]] ->
        {:ok, Map.put(payload, "sender_participant_id", UUID.load!(sender)), response_count}

      [] ->
        {:error, :card_not_found}
    end
  end

  defp response_rules(card, identity, input) do
    cond do
      not Validation.visible_to?(card, identity.participant_id) ->
        {:error, :card_not_found}

      not Validation.responder?(card, identity.participant_id) ->
        {:error, :capability_denied}

      card["state"] != "open" ->
        {:error, :card_closed}

      input["revision"] < card["revision"] ->
        {:error, :card_stale}

      input["revision"] > card["revision"] ->
        {:error, :invalid_payload}

      Validation.validate_response_values(card, input["action_id"], input["values"]) != :ok ->
        {:error, :invalid_payload}

      true ->
        :ok
    end
  end

  defp insert_response(connection, identity, input, response_count) do
    if response_count >= 500 do
      Shared.rollback_error(connection, :card_limit_exceeded)
    else
      insert_valid_response(connection, identity, input)
    end
  end

  defp insert_valid_response(connection, identity, input) do
    now = Shared.database_now(connection)

    response = %{
      "card_id" => input["card_id"],
      "revision" => input["revision"],
      "responder_participant_id" => identity.participant_id,
      "action_id" => input["action_id"],
      "values" => input["values"],
      "created_at" => Shared.iso(now)
    }

    rows =
      Postgrex.query!(
        connection,
        "insert into sync_agent_card_responses (tenant_id, space_id, episode_id, card_id, revision, responder_participant_id, action_id, values, created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict do nothing returning 1",
        Shared.write_params(identity) ++
          [
            input["card_id"],
            input["revision"],
            UUID.dump!(identity.participant_id),
            input["action_id"],
            input["values"],
            now
          ]
      ).rows

    case rows do
      [[1]] -> {:ok, response}
      [] -> Shared.rollback_error(connection, :already_responded)
    end
  end
end
