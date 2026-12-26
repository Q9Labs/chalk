defmodule ChalkSync.Database.Listener do
  @moduledoc """
  The one connection on which Sync LISTENs.

  The database has few connections, and two Syncs run side by side during a deploy, so the parts of Sync that hear
  notifications share this one. Each part keeps a process of its own: one that is slow, or that crashes, delays nobody
  else.

  A subscriber gets `{ChalkSync.Database.Listener, channel, payload}`. It also gets `{ChalkSync.Database.Listener, :ready}`
  whenever LISTEN is established, and `:offline` when it is lost. What was sent in between is gone, so `:ready` is the
  moment to read again.
  """

  @behaviour Postgrex.SimpleConnection

  alias ChalkSync.Database
  alias Postgrex.SimpleConnection

  @registry __MODULE__.Registry

  @doc "Who hears what. It outlives the connection, so a subscriber stays subscribed when that one restarts."
  def registry_child, do: {Registry, keys: :duplicate, name: @registry}

  def child_spec(options),
    do: %{
      id: Keyword.get(options, :name, __MODULE__),
      start: {__MODULE__, :start_link, [options]}
    }

  def start_link(options) do
    {:ok, connection} = Database.listener_options(Keyword.fetch!(options, :url))
    name = Keyword.get(options, :name, __MODULE__)

    SimpleConnection.start_link(
      __MODULE__,
      %{name: name, status: :offline, channels: Keyword.fetch!(options, :channels)},
      connection ++ [name: name, sync_connect: false]
    )
  end

  @doc "Subscribes the calling process."
  @spec subscribe([String.t()], atom()) :: :ok
  def subscribe(channels, listener \\ __MODULE__) do
    for key <- [:status | channels],
        do: {:ok, _} = Registry.register(@registry, {listener, key}, nil)

    # It may have been ready for long. When it is not up yet, it says so itself.
    if pid = Process.whereis(listener), do: send(pid, {:status_for, self()})
    :ok
  end

  # Also after a crash, which could not say that it was going.
  @impl true
  def init(state), do: {:ok, announce(state, :offline)}

  @impl true
  def handle_connect(state),
    do: {:query, Enum.map_join(state.channels, ";", &"LISTEN #{&1}"), state}

  @impl true
  def handle_result(%Postgrex.Error{} = error, _state), do: raise(error)
  def handle_result(_listening, state), do: {:noreply, announce(state, :ready)}

  @impl true
  def handle_disconnect(state), do: {:noreply, announce(state, :offline)}

  @impl true
  def handle_info({:status_for, pid}, state) do
    send(pid, {__MODULE__, state.status})
    {:noreply, state}
  end

  def handle_info(_message, state), do: {:noreply, state}

  @impl true
  def notify(channel, payload, state), do: tell(state, channel, {__MODULE__, channel, payload})

  defp announce(state, status) do
    tell(state, :status, {__MODULE__, status})
    %{state | status: status}
  end

  defp tell(%{name: name}, key, message) do
    Registry.dispatch(@registry, {name, key}, fn subscribers ->
      for {pid, nil} <- subscribers, do: send(pid, message)
    end)
  end
end
