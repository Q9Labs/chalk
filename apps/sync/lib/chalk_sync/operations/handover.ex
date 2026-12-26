defmodule ChalkSync.Operations.Handover do
  @moduledoc """
  Keeps an Episode together while one Sync takes over from another.

  Whether a person counts as connected is known only to the Sync that holds the socket, and clients fetch sound and
  picture only of people who are connected. So the people of an Episode that is on two Syncs do not hear each other.
  That happens while the Episodes of a stopping Sync wait for their turn, and somebody joins or dials again.

  The stopping Sync says that it leaves. The other one answers with every Episode it has, and names each further one
  as it comes. The stopping Sync lets those Episodes go at once, without waiting for their turn. With one Sync
  running, nobody says anything.
  """

  alias ChalkSync.Episodes.Coordinator
  alias ChalkSync.Operations.Handover.Notice
  alias ChalkSync.Stateholder.EpisodeKey

  @leaving "leaving"
  @leaving_key {__MODULE__, :leaving}

  @doc "This Sync stops. From now on it lets go of every Episode that another Sync names."
  @spec leave() :: :ok
  def leave do
    :persistent_term.put(@leaving_key, true)
    Notice.publish([@leaving])
  end

  @doc "Handles what a Sync said, this one included."
  @spec heard(String.t() | EpisodeKey.t()) :: :ok
  def heard(@leaving) do
    if not leaving?(), do: Notice.neighbour_leaves(Coordinator.episodes())
    :ok
  end

  def heard(%EpisodeKey{} = episode) do
    if leaving?() do
      with pid when is_pid(pid) <- Coordinator.whereis(episode), do: Coordinator.drain(pid)
    end

    :ok
  end

  defp leaving?, do: :persistent_term.get(@leaving_key, false)
end
