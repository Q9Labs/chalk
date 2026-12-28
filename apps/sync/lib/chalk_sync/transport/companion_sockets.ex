defmodule ChalkSync.Transport.CompanionSockets do
  @moduledoc """
  The sockets that belong to an Episode without being part of its Coordinator: boards and annotation Helpers.

  When the Episode leaves this Sync they close with it, so that everything of one class arrives at the next Sync
  together. Each gets `:server_draining` and closes with 1012.
  """

  alias ChalkSync.Stateholder.EpisodeKey

  @spec join(EpisodeKey.t()) :: :ok
  def join(%EpisodeKey{} = episode), do: :pg.join(group(episode), self())

  @spec close(EpisodeKey.t()) :: :ok
  def close(%EpisodeKey{} = episode), do: close_group(group(episode))

  @doc "Closes those whose Episode has nobody else on this Sync any more."
  @spec close_all() :: :ok
  def close_all do
    for {__MODULE__, _episode} = group <- :pg.which_groups(), do: close_group(group)
    :ok
  end

  defp close_group(group),
    do: Enum.each(:pg.get_local_members(group), &send(&1, :server_draining))

  defp group(episode), do: {__MODULE__, EpisodeKey.authority_key(episode)}
end
