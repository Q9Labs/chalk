defmodule ChalkSync.AgentCards.Repository.Private do
  @moduledoc false

  alias ChalkSync.AgentCards.Fanout
  alias ChalkSync.AgentCards.Repository.Shared
  alias ChalkSync.Stateholder.Identity
  alias ChalkSync.UUID

  def run(connection, %Identity{} = identity, input) do
    with :ok <- Shared.lock_active_episode(connection, identity),
         {:ok, sender} <- active_sender(connection, identity),
         {:ok, recipient} <- recipient(connection, identity, input["to_participant_id"]),
         :ok <- distinct_parties(identity, input),
         :ok <- authorize(sender, recipient),
         {:ok, message, outcome} <- write_message(connection, identity, input, sender) do
      if outcome == :committed,
        do: Fanout.notify_private(connection, identity.episode, message)

      %{message: message, outcome: outcome}
    else
      {:error, reason} -> Shared.rollback_error(connection, reason)
    end
  end

  defp active_sender(connection, identity) do
    case row(connection, identity, identity.participant_id) do
      nil ->
        {:error, :capability_denied}

      sender ->
        if sender.active and sender.generation == identity.participant_generation,
          do: {:ok, sender},
          else: {:error, :capability_denied}
    end
  end

  defp recipient(_connection, _identity, recipient_id) when not is_binary(recipient_id),
    do: {:error, :invalid_payload}

  defp recipient(connection, identity, recipient_id) do
    case row(connection, identity, recipient_id) do
      nil -> {:error, :recipient_not_found}
      recipient -> {:ok, recipient}
    end
  end

  defp row(connection, identity, participant_id) do
    params = Shared.episode_params(identity) ++ [UUID.dump!(participant_id)]

    Postgrex.query!(
      connection,
      "select p.generation,p.status,p.capabilities,coalesce(i.kind,'guest'),p.name from participants p left join identities i on i.tenant_id=p.tenant_id and i.id=p.identity_id where p.tenant_id=$1 and p.episode_id=$2 and p.id=$3",
      params
    ).rows
    |> List.first()
    |> case do
      [generation, status, capabilities, kind, display] ->
        %{
          generation: generation,
          active: status in ["joining", "active"],
          capabilities: capabilities,
          kind: kind,
          display_name: display
        }

      nil ->
        nil
    end
  end

  defp distinct_parties(identity, input) do
    if input["to_participant_id"] == identity.participant_id,
      do: {:error, :invalid_payload},
      else: :ok
  end

  defp authorize(sender, recipient) do
    cond do
      not is_binary(sender.display_name) or sender.display_name == "" ->
        {:error, :capability_denied}

      "sendChat" not in sender.capabilities ->
        {:error, :capability_denied}

      sender.kind == "agent" == (recipient.kind == "agent") ->
        {:error, :capability_denied}

      true ->
        :ok
    end
  end

  defp write_message(connection, identity, input, sender) do
    params =
      Shared.episode_params(identity) ++
        [UUID.dump!(identity.participant_id), UUID.dump!(input["client_message_id"])]

    existing =
      Postgrex.query!(
        connection,
        "select message_id,to_participant_id,display_name,text,created_at from sync_agent_private_messages where tenant_id=$1 and episode_id=$2 and from_participant_id=$3 and client_message_id=$4",
        params
      ).rows

    case existing do
      [] -> insert(connection, identity, input, sender)
      [[id, to, display, text, at]] -> duplicate(id, to, display, text, at, identity, input)
    end
  end

  defp insert(connection, identity, input, sender) do
    [[count]] =
      Postgrex.query!(
        connection,
        "select count(*) from sync_agent_private_messages where tenant_id=$1 and episode_id=$2",
        Shared.episode_params(identity)
      ).rows

    if count >= 5_000,
      do: Shared.rollback_error(connection, :limit_exceeded),
      else: insert_within_limit(connection, identity, input, sender)
  end

  defp insert_within_limit(connection, identity, input, sender) do
    now = Shared.database_now(connection)
    id = UUID.generate()

    message = %{
      "message_id" => id,
      "client_message_id" => input["client_message_id"],
      "from_participant_id" => identity.participant_id,
      "to_participant_id" => input["to_participant_id"],
      "display_name" => sender.display_name,
      "text" => input["text"],
      "created_at" => Shared.iso(now)
    }

    Postgrex.query!(
      connection,
      "insert into sync_agent_private_messages (tenant_id,space_id,episode_id,message_id,client_message_id,from_participant_id,to_participant_id,display_name,text,created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      Shared.write_params(identity) ++
        [
          UUID.dump!(id),
          UUID.dump!(input["client_message_id"]),
          UUID.dump!(identity.participant_id),
          UUID.dump!(input["to_participant_id"]),
          sender.display_name,
          input["text"],
          now
        ]
    )

    {:ok, message, :committed}
  end

  defp duplicate(id, to, display, text, at, identity, input) do
    stored = %{
      "message_id" => UUID.load!(id),
      "client_message_id" => input["client_message_id"],
      "from_participant_id" => identity.participant_id,
      "to_participant_id" => UUID.load!(to),
      "display_name" => display,
      "text" => text,
      "created_at" => Shared.iso(at)
    }

    if stored["to_participant_id"] == input["to_participant_id"] and text == input["text"],
      do: {:ok, stored, :duplicate},
      else: {:error, :invalid_payload}
  end
end
