defmodule ChalkSync.AgentCards.Repository do
  @moduledoc "Postgres authority for agent cards and their responses."

  alias ChalkSync.AgentCards.Validation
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
    result =
      Postgrex.transaction(
        Database.connection(identity.episode),
        fn connection -> send_in_transaction(connection, identity, input) end,
        timeout: @timeout,
        commit_comment: "chalk sync agent card send"
      )

    transaction_result(result)
  rescue
    _ -> {:error, :dependency_unavailable}
  catch
    :exit, _ -> {:error, :dependency_unavailable}
  end

  defp send_in_transaction(connection, identity, input) do
    Postgrex.query!(connection, TransactionSettings.sql(:default), [])

    with :ok <- lock_active_episode(connection, identity),
         :ok <- authorize_agent(connection, identity),
         :ok <- known_participants(connection, identity, input),
         {:ok, addressed} <- addressed_participants(connection, identity, input["audience"]),
         {:ok, outcome, card} <- write_card(connection, identity, input) do
      %{outcome: outcome, card: card, addressed_participant_ids: addressed}
    else
      {:error, reason} -> Postgrex.rollback(connection, {:error, reason})
    end
  end

  defp write_card(connection, identity, input) do
    params = episode_params(identity) ++ [input["card_id"]]

    existing =
      Postgrex.query!(
        connection,
        "select revision, revision_count, payload, created_at from sync_agent_cards where tenant_id=$1 and episode_id=$2 and card_id=$3 for update",
        params
      ).rows

    case existing do
      [] ->
        insert_card(connection, identity, input)

      [[stored_revision, count, payload, created_at]] ->
        revise_card(connection, identity, input, stored_revision, count, payload, created_at)
    end
  end

  defp insert_card(connection, identity, input) do
    [[count]] =
      Postgrex.query!(
        connection,
        "select count(*) from sync_agent_cards where tenant_id=$1 and episode_id=$2",
        episode_params(identity)
      ).rows

    if count >= 64 do
      Postgrex.rollback(connection, {:error, :card_limit_exceeded})
    else
      now = database_now(connection)
      card = stamp_card(input, identity.participant_id, now, now)

      # credo:disable-for-next-line Credo.Check.Readability.WithSingleClause - rollback and success share one boundary
      with :ok <- Validation.encoded_size(card) do
        Postgrex.query!(
          connection,
          "insert into sync_agent_cards (tenant_id, episode_id, card_id, revision, revision_count, sender_participant_id, state, audience, responders, payload, created_at, updated_at) values ($1,$2,$3,$4,1,$5,$6,$7,$8,$9,$10,$10)",
          episode_params(identity) ++
            [
              input["card_id"],
              input["revision"],
              UUID.dump!(identity.participant_id),
              input["state"],
              uuid_array(input["audience"]),
              uuid_array(input["responders"]),
              card,
              now
            ]
        )

        {:ok, :committed, card}
      else
        _ -> Postgrex.rollback(connection, {:error, :invalid_payload})
      end
    end
  end

  defp revise_card(connection, identity, input, stored_revision, count, payload, created_at) do
    cond do
      input["revision"] == stored_revision and Validation.identical_agent_fields?(payload, input) ->
        {:ok, :duplicate, payload}

      input["revision"] <= stored_revision ->
        Postgrex.rollback(connection, {:error, :card_revision_conflict})

      count >= 50 ->
        Postgrex.rollback(connection, {:error, :card_limit_exceeded})

      true ->
        now = database_now(connection)
        card = stamp_card(input, identity.participant_id, created_at, now)

        # credo:disable-for-next-line Credo.Check.Readability.WithSingleClause - rollback and success share one boundary
        with :ok <- Validation.encoded_size(card) do
          Postgrex.query!(
            connection,
            "update sync_agent_cards set revision=$4, revision_count=revision_count+1, state=$5, audience=$6, responders=$7, payload=$8, updated_at=$9 where tenant_id=$1 and episode_id=$2 and card_id=$3",
            episode_params(identity) ++
              [
                input["card_id"],
                input["revision"],
                input["state"],
                uuid_array(input["audience"]),
                uuid_array(input["responders"]),
                card,
                now
              ]
          )

          {:ok, :committed, card}
        else
          _ -> Postgrex.rollback(connection, {:error, :invalid_payload})
        end
    end
  end

  def respond(%Identity{} = identity, input) do
    result =
      Postgrex.transaction(
        Database.connection(identity.episode),
        fn connection -> respond_in_transaction(connection, identity, input) end,
        timeout: @timeout,
        commit_comment: "chalk sync agent card response"
      )

    transaction_result(result)
  rescue
    _ -> {:error, :dependency_unavailable}
  catch
    :exit, _ -> {:error, :dependency_unavailable}
  end

  defp respond_in_transaction(connection, identity, input) do
    Postgrex.query!(connection, TransactionSettings.sql(:default), [])

    with :ok <- lock_active_episode(connection, identity),
         :ok <- active_participant(connection, identity),
         {:ok, card, revision_count} <- lock_card(connection, identity, input["card_id"]),
         :ok <- response_rules(card, identity, input),
         {:ok, response} <- insert_response(connection, identity, input, card, revision_count) do
      %{response: response, sender_participant_id: card["sender_participant_id"]}
    else
      {:error, reason} -> Postgrex.rollback(connection, {:error, reason})
    end
  end

  defp lock_card(connection, identity, card_id) do
    rows =
      Postgrex.query!(
        connection,
        "select payload, (select count(*) from sync_agent_card_responses r where r.tenant_id=c.tenant_id and r.episode_id=c.episode_id and r.card_id=c.card_id) from sync_agent_cards c where tenant_id=$1 and episode_id=$2 and card_id=$3 for update of c",
        episode_params(identity) ++ [card_id]
      ).rows

    case rows do
      [[payload, response_count]] -> {:ok, payload, response_count}
      [] -> {:error, :card_not_found}
    end
  end

  defp response_rules(card, identity, input) do
    cond do
      card["state"] != "open" ->
        {:error, :card_closed}

      input["revision"] < card["revision"] ->
        {:error, :card_stale}

      input["revision"] > card["revision"] ->
        {:error, :invalid_payload}

      not Validation.responder?(card, identity.participant_id) ->
        {:error, :capability_denied}

      Validation.validate_response_values(card, input["action_id"], input["values"]) != :ok ->
        {:error, :invalid_payload}

      true ->
        :ok
    end
  end

  defp insert_response(connection, identity, input, card, response_count) do
    if response_count >= 500 do
      Postgrex.rollback(connection, {:error, :card_limit_exceeded})
    else
      now = database_now(connection)

      response = %{
        "card_id" => input["card_id"],
        "revision" => input["revision"],
        "responder_participant_id" => identity.participant_id,
        "action_id" => input["action_id"],
        "values" => input["values"],
        "created_at" => iso(now)
      }

      rows =
        Postgrex.query!(
          connection,
          "insert into sync_agent_card_responses (tenant_id, episode_id, card_id, revision, responder_participant_id, action_id, values, created_at) values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing returning 1",
          episode_params(identity) ++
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
        [] -> Postgrex.rollback(connection, {:error, :already_responded})
      end
    end
  end

  defp lock_active_episode(connection, identity) do
    rows =
      Postgrex.query!(
        connection,
        "select status from episodes where tenant_id=$1 and id=$2 for update",
        [UUID.dump!(identity.episode.tenant_id), UUID.dump!(identity.episode.episode_id)]
      ).rows

    case rows do
      [["active"]] -> :ok
      [_ended] -> {:error, :episode_ended}
      [] -> {:error, :episode_ended}
    end
  end

  defp authorize_agent(connection, identity) do
    case participant_row(connection, identity) do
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

  defp active_participant(connection, identity) do
    case participant_row(connection, identity) do
      [generation, status, _capabilities, _kind]
      when generation == identity.participant_generation and status in ["joining", "active"] ->
        :ok

      [_generation, _status, _capabilities, _kind] ->
        {:error, :capability_denied}

      [] ->
        {:error, :capability_denied}
    end
  end

  defp participant_row(connection, identity) do
    Postgrex.query!(
      connection,
      "select p.generation, p.status, p.capabilities, coalesce(i.kind, 'guest') from participants p left join identities i on i.tenant_id=p.tenant_id and i.id=p.identity_id where p.tenant_id=$1 and p.episode_id=$2 and p.id=$3 for update of p",
      episode_params(identity) ++ [UUID.dump!(identity.participant_id)]
    ).rows
    |> List.first() || []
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
          episode_params(identity) ++ [Enum.map(ids, &UUID.dump!/1)]
        ).rows

      if count == length(ids), do: :ok, else: {:error, :audience_unknown_participant}
    end
  end

  defp addressed_participants(connection, identity, nil) do
    rows =
      Postgrex.query!(
        connection,
        "select id from participants where tenant_id=$1 and episode_id=$2 and status in ('joining','active')",
        episode_params(identity)
      ).rows

    {:ok, Enum.map(rows, fn [id] -> UUID.load!(id) end)}
  end

  defp addressed_participants(_connection, _identity, audience), do: {:ok, audience}

  defp stamp_card(input, sender, created_at, updated_at) do
    input
    |> Map.put("sender_participant_id", sender)
    |> Map.put("created_at", iso(created_at))
    |> Map.put("updated_at", iso(updated_at))
  end

  defp database_now(connection),
    do: Postgrex.query!(connection, "select now()", []).rows |> hd() |> hd()

  defp iso(%DateTime{} = value),
    do: value |> DateTime.truncate(:millisecond) |> DateTime.to_iso8601()

  defp iso(%NaiveDateTime{} = value), do: value |> DateTime.from_naive!("Etc/UTC") |> iso()

  defp episode_params(identity),
    do: [UUID.dump!(identity.episode.tenant_id), UUID.dump!(identity.episode.episode_id)]

  defp uuid_array(nil), do: nil
  defp uuid_array(values), do: Enum.map(values, &UUID.dump!/1)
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
