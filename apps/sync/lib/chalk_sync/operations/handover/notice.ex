defmodule ChalkSync.Operations.Handover.Notice do
  @moduledoc "Tells the other Sync which Episodes are on this one. Kept apart so that a Coordinator can use it."

  alias ChalkSync.Database
  alias ChalkSync.Stateholder.EpisodeKey

  @channel "chalk_sync_handover"
  @neighbour_key {__MODULE__, :neighbour_leaves_until}
  # The container's stop limit in the Quadlet. After it the other Sync is gone.
  @neighbour_ms 15_000

  @spec channel() :: String.t()
  def channel, do: @channel

  @doc "An Episode starts on this Sync. Another Sync hears of it only while that one leaves."
  @spec arrived(EpisodeKey.t()) :: :ok
  def arrived(%EpisodeKey{} = episode) do
    if now() < :persistent_term.get(@neighbour_key, now()), do: publish_later([name(episode)])
    :ok
  end

  @doc "Another Sync leaves. It is told of the Episodes here, and until it is gone of each further one."
  @spec neighbour_leaves([EpisodeKey.t()]) :: :ok
  def neighbour_leaves(episodes) do
    :persistent_term.put(@neighbour_key, now() + @neighbour_ms)
    publish_later(Enum.map(episodes, &name/1))
  end

  # Without the database nobody can join elsewhere either, and the turns come all the same.
  @spec publish([String.t()]) :: :ok
  def publish(payloads) do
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

  defp publish_later([]), do: :ok

  defp publish_later(payloads) do
    {:ok, _pid} =
      Task.Supervisor.start_child(ChalkSync.CommandTaskSupervisor, fn -> publish(payloads) end)

    :ok
  end

  defp name(episode),
    do: Enum.join([episode.tenant_id, episode.space_id, episode.episode_id], ":")

  defp now, do: System.monotonic_time(:millisecond)
end
