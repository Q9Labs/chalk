defmodule ChalkSync.AgentCards.Fanout.Membership do
  @moduledoc false

  alias ChalkSync.UUID

  def active(_episode, []), do: MapSet.new()

  def active(episode, subscribers) do
    ids = subscribers |> Enum.map(& &1.participant_id) |> Enum.uniq()
    params = [UUID.dump!(episode.tenant_id), UUID.dump!(episode.episode_id)]

    case Postgrex.query!(
           ChalkSync.Database.connection(episode, 1),
           "select exists(select 1 from episodes where tenant_id=$1 and id=$2)",
           params,
           timeout: 1_000
         ).rows do
      [[false]] ->
        :unknown

      [[true]] ->
        rows =
          Postgrex.query!(
            ChalkSync.Database.connection(episode, 1),
            "select id from participants where tenant_id=$1 and episode_id=$2 and id = any($3) and status in ('joining','active')",
            params ++ [Enum.map(ids, &UUID.dump!/1)],
            timeout: 1_000
          ).rows

        MapSet.new(Enum.map(rows, fn [id] -> UUID.load!(id) end))
    end
  rescue
    _ -> MapSet.new()
  catch
    :exit, _ -> MapSet.new()
  end
end
