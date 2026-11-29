defmodule ChalkSync.AgentCards.Repository.Shared do
  @moduledoc false

  alias ChalkSync.Stateholder.Identity
  alias ChalkSync.UUID

  def episode_params(identity),
    do: [UUID.dump!(identity.episode.tenant_id), UUID.dump!(identity.episode.episode_id)]

  def write_params(identity) do
    [
      UUID.dump!(identity.episode.tenant_id),
      UUID.dump!(identity.episode.space_id),
      UUID.dump!(identity.episode.episode_id)
    ]
  end

  def uuid_array(nil), do: nil
  def uuid_array(values), do: Enum.map(values, &UUID.dump!/1)

  def lock_active_episode(connection, %Identity{} = identity) do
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

  def participant_row(connection, %Identity{} = identity) do
    Postgrex.query!(
      connection,
      "select p.generation, p.status, p.capabilities, coalesce(i.kind, 'guest') from participants p left join identities i on i.tenant_id=p.tenant_id and i.id=p.identity_id where p.tenant_id=$1 and p.episode_id=$2 and p.id=$3 for update of p",
      episode_params(identity) ++ [UUID.dump!(identity.participant_id)]
    ).rows
    |> List.first() || []
  end

  def active_participant(connection, identity) do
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

  def database_now(connection),
    do: Postgrex.query!(connection, "select now()", []).rows |> hd() |> hd()

  def iso(%DateTime{} = value),
    do: value |> DateTime.truncate(:millisecond) |> DateTime.to_iso8601()

  def iso(%NaiveDateTime{} = value), do: value |> DateTime.from_naive!("Etc/UTC") |> iso()

  def rollback_error(connection, reason), do: Postgrex.rollback(connection, {:error, reason})
end
