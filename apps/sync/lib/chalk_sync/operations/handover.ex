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

  alias ChalkSync.Database
  alias ChalkSync.Episodes.Coordinator
  alias ChalkSync.Stateholder.EpisodeKey

  @channel "chalk_sync_handover"
  @leaving "leaving"
  @leaving_key {__MODULE__, :leaving}
  @neighbour_key {__MODULE__, :neighbour_leaves_until}
  # The container's stop limit in the Quadlet. After it the other Sync is gone.
  @neighbour_ms 15_000

  @spec channel() :: String.t()
  def channel, do: @channel

  @doc "This Sync stops. From now on it lets go of every Episode that another Sync names."
  @spec leave() :: :ok
  def leave do
    :persistent_term.put(@leaving_key, true)
    publish([@leaving])
  end

  @doc "An Episode starts on this Sync."
  @spec arrived(EpisodeKey.t()) :: :ok
  def arrived(%EpisodeKey{} = episode) do
    if now() < :persistent_term.get(@neighbour_key, now()), do: publish_later([name(episode)])
    :ok
  end

  @doc "Handles what a Sync said, this one included."
  @spec heard(String.t() | EpisodeKey.t()) :: :ok
  def heard(@leaving) do
    if not leaving?() do
      :persistent_term.put(@neighbour_key, now() + @neighbour_ms)
      publish_later(Enum.map(Coordinator.episodes(), &name/1))
    end

    :ok
  end

  def heard(%EpisodeKey{} = episode) do
    if leaving?() do
      with pid when is_pid(pid) <- Coordinator.whereis(episode), do: Coordinator.drain(pid)
    end

    :ok
  end

  defp leaving?, do: :persistent_term.get(@leaving_key, false)

  defp name(episode),
    do: Enum.join([episode.tenant_id, episode.space_id, episode.episode_id], ":")

  defp publish_later([]), do: :ok

  defp publish_later(payloads) do
    {:ok, _pid} =
      Task.Supervisor.start_child(ChalkSync.CommandTaskSupervisor, fn -> publish(payloads) end)

    :ok
  end

  # Without the database nobody can join elsewhere either, and the turns come all the same.
  defp publish(payloads) do
    Database.guard(
      fn ->
        Postgrex.query(
          Database.connection_for(:background),
          "select pg_notify('#{@channel}', payload) from unnest($1::text[]) as said(payload)",
          [payloads],
          timeout: 1_000
        )
      end,
      :unavailable
    )

    :ok
  end

  defp now, do: System.monotonic_time(:millisecond)
end
