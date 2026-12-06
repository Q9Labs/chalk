defmodule ChalkSync.AgentCards.Repository.Send do
  @moduledoc false

  alias ChalkSync.AgentCards.Fanout
  alias ChalkSync.AgentCards.Repository.Shared
  alias ChalkSync.AgentCards.Validation
  alias ChalkSync.Stateholder.Identity
  alias ChalkSync.UUID

  def run(connection, %Identity{} = identity, input) do
    with :ok <- Shared.lock_active_episode(connection, identity),
         :ok <- authorize_agent(connection, identity),
         :ok <- known_participants(connection, identity, input),
         {:ok, outcome, card, previous} <- write_card(connection, identity, input) do
      if outcome == :committed,
        do: Fanout.notify_card(connection, identity.episode, card, previous)

      %{outcome: outcome, card: card}
    else
      {:error, reason} -> Shared.rollback_error(connection, reason)
    end
  end

  defp authorize_agent(connection, identity) do
    case Shared.participant_row(connection, identity) do
      [generation, status, capabilities, kind]
      when generation == identity.participant_generation and status in ["joining", "active"] ->
        if kind == "agent" and "sendChat" in capabilities,
          do: :ok,
          else: {:error, :capability_denied}

      [_generation, _status, _capabilities, _kind] ->
        {:error, :capability_denied}

      [] ->
        {:error, :capability_denied}
    end
  end

  defp write_card(connection, identity, input) do
    rows =
      Postgrex.query!(
        connection,
        "select revision, revision_count, payload, created_at, sender_participant_id from sync_agent_cards where tenant_id=$1 and episode_id=$2 and card_id=$3 for update",
        Shared.episode_params(identity) ++ [input["card_id"]]
      ).rows

    case rows do
      [] ->
        insert_card(connection, identity, input)

      [[revision, count, payload, created_at, sender]] ->
        revise_card(
          connection,
          identity,
          input,
          revision,
          count,
          payload,
          created_at,
          UUID.load!(sender)
        )
    end
  end

  defp insert_card(connection, identity, input) do
    [[count]] =
      Postgrex.query!(
        connection,
        "select count(*) from sync_agent_cards where tenant_id=$1 and episode_id=$2",
        Shared.episode_params(identity)
      ).rows

    if count >= 64 do
      Shared.rollback_error(connection, :card_limit_exceeded)
    else
      insert_valid_card(connection, identity, input)
    end
  end

  defp insert_valid_card(connection, identity, input) do
    now = Shared.database_now(connection)
    card = stamp_card(input, identity.participant_id, now, now)

    case Validation.encoded_size(card) do
      :ok ->
        Postgrex.query!(
          connection,
          "insert into sync_agent_cards (tenant_id, space_id, episode_id, card_id, revision, revision_count, sender_participant_id, payload, created_at, updated_at) values ($1,$2,$3,$4,$5,1,$6,$7,$8,$8)",
          Shared.write_params(identity) ++
            [input["card_id"], input["revision"], UUID.dump!(identity.participant_id), card, now]
        )

        {:ok, :committed, card, nil}

      {:error, :invalid_payload} ->
        Shared.rollback_error(connection, :invalid_payload)
    end
  end

  defp revise_card(
         connection,
         identity,
         input,
         stored_revision,
         count,
         payload,
         created_at,
         sender
       ) do
    cond do
      sender != identity.participant_id ->
        Shared.rollback_error(connection, :capability_denied)

      input["revision"] == stored_revision and Validation.identical_agent_fields?(payload, input) ->
        {:ok, :duplicate, payload, nil}

      input["revision"] <= stored_revision ->
        Shared.rollback_error(connection, :card_revision_conflict)

      count >= 50 ->
        Shared.rollback_error(connection, :card_limit_exceeded)

      true ->
        with {:ok, outcome, card} <-
               update_valid_card(connection, identity, input, created_at, sender) do
          {:ok, outcome, card, {:audience, payload["audience"]}}
        end
    end
  end

  defp update_valid_card(connection, identity, input, created_at, sender) do
    now = Shared.database_now(connection)
    card = stamp_card(input, sender, created_at, now)

    case Validation.encoded_size(card) do
      :ok ->
        Postgrex.query!(
          connection,
          "update sync_agent_cards set revision=$4, revision_count=revision_count+1, payload=$5, updated_at=$6 where tenant_id=$1 and episode_id=$2 and card_id=$3",
          Shared.episode_params(identity) ++ [input["card_id"], input["revision"], card, now]
        )

        drop_superseded_answers(connection, identity, input)
        {:ok, :committed, card}

      {:error, :invalid_payload} ->
        Shared.rollback_error(connection, :invalid_payload)
    end
  end

  defp known_participants(connection, identity, input) do
    ids = Enum.uniq((input["audience"] || []) ++ (input["responders"] || []))

    if ids == [] do
      :ok
    else
      [[count]] =
        Postgrex.query!(
          connection,
          "select count(*) from participants where tenant_id=$1 and episode_id=$2 and id = any($3)",
          Shared.episode_params(identity) ++ [Enum.map(ids, &UUID.dump!/1)]
        ).rows

      if count == length(ids), do: :ok, else: {:error, :audience_unknown_participant}
    end
  end

  # A card's answers are the answers to its last open revision. An open replacement asks afresh, so the answers to
  # earlier revisions stop counting; a close keeps them as the card's result.
  defp drop_superseded_answers(connection, identity, %{"state" => "open"} = input) do
    Postgrex.query!(
      connection,
      "delete from sync_agent_card_responses where tenant_id=$1 and episode_id=$2 and card_id=$3 and revision<$4",
      Shared.episode_params(identity) ++ [input["card_id"], input["revision"]]
    )
  end

  defp drop_superseded_answers(_connection, _identity, _closed), do: :ok

  defp stamp_card(input, sender, created_at, updated_at) do
    input
    |> Map.put("sender_participant_id", sender)
    |> Map.put("created_at", Shared.iso(created_at))
    |> Map.put("updated_at", Shared.iso(updated_at))
  end
end
