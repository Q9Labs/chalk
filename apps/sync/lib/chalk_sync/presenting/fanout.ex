defmodule ChalkSync.Presenting.Fanout do
  @moduledoc """
  Committed presenting invalidations.

  A notification sent while LISTEN is down is lost, so every time LISTEN is (re)established each
  presenting socket on this node re-reads once. Sockets therefore only poll as a slow safety net.
  """

  use GenServer

  alias ChalkSync.Database.Listener
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.UUID

  @channel "chalk_presenting"

  def start_link(options),
    do: GenServer.start_link(__MODULE__, options, name: Keyword.get(options, :name, __MODULE__))

  def channel, do: @channel

  def group(episode), do: {__MODULE__, EpisodeKey.authority_key(episode)}
  def join(episode), do: :pg.join(group(episode), self())
  def leave(episode), do: :pg.leave(group(episode), self())

  @doc "Asks every presenting socket on this node to re-read its Episode's state."
  def invalidate_all do
    for {__MODULE__, _key} = group <- :pg.which_groups(),
        pid <- :pg.get_local_members(group),
        do: send(pid, :presenting_changed)

    :ok
  end

  @impl true
  def init(options) do
    :ok = Listener.subscribe([@channel], Keyword.get(options, :listener, Listener))
    {:ok, nil}
  end

  @impl true
  def handle_info({Listener, :ready}, state) do
    invalidate_all()
    {:noreply, state}
  end

  def handle_info({Listener, :offline}, state), do: {:noreply, state}

  def handle_info({Listener, @channel, payload}, state) do
    with [tenant, space, episode] <- String.split(payload, ":"),
         true <- Enum.all?([tenant, space, episode], &match?({:ok, _}, UUID.dump(&1))) do
      key = %EpisodeKey{tenant_id: tenant, space_id: space, episode_id: episode}
      for pid <- :pg.get_local_members(group(key)), do: send(pid, :presenting_changed)
    end

    {:noreply, state}
  end
end
