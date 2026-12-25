defmodule ChalkSync.ScreenAnnotation.Fanout do
  @moduledoc """
  Committed layer invalidations and disposable cross-node presence.

  Each annotation surface runs one instance with its own channels and Presence server.
  """

  @behaviour Postgrex.SimpleConnection

  alias ChalkSync.Database
  alias ChalkSync.ScreenAnnotation.Presence
  alias ChalkSync.ScreenAnnotation.PresenceRelay
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.UUID
  alias Postgrex.SimpleConnection

  @control_channel "chalk_screen_annotation"
  @presence_channel "chalk_annotation_presence"

  def child_spec(options) do
    name = Keyword.get(options, :name, __MODULE__)
    %{id: name, start: {__MODULE__, :start_link, [options]}}
  end

  def start_link(options) do
    url = Keyword.fetch!(options, :url)
    {:ok, opts} = Database.connection_options(url)
    {:ok, listener_opts} = Database.listener_options(url)

    channels = %{
      source: Keyword.fetch!(options, :source_id),
      presence: Keyword.get(options, :presence, Presence),
      control: Keyword.get(options, :control_channel, @control_channel),
      relay: Keyword.get(options, :presence_channel, @presence_channel)
    }

    SimpleConnection.start_link(
      __MODULE__,
      {opts, channels},
      listener_opts ++ [name: Keyword.get(options, :name, __MODULE__), sync_connect: false]
    )
  end

  @impl true
  def init({opts, channels}) do
    :ok = Presence.watch_listener(channels.presence)
    {:ok, publisher} = Postgrex.start_link(opts)

    # A slow presence write must not delay access revocations on the listener.
    {:ok, _relay} =
      PresenceRelay.start_link(publisher, channels.source, channels.relay, channels.presence)

    {:ok, channels}
  end

  @impl true
  def handle_connect(channels),
    do: {:query, "LISTEN #{channels.control}; LISTEN #{channels.relay}", channels}

  @impl true
  def handle_result([%{command: :listen}, %{command: :listen}], channels) do
    :ok = Presence.listener_status(:ready, channels.presence)
    {:noreply, channels}
  end

  def handle_result(%Postgrex.Error{} = error, _channels), do: raise(error)

  @impl true
  def handle_disconnect(channels) do
    :ok = Presence.listener_status(:offline, channels.presence)
    {:noreply, channels}
  end

  @impl true
  def notify(channel, payload, %{control: channel} = channels) do
    with [tenant, space, episode, kind] when kind in ["control", "marks"] <-
           String.split(payload, ":"),
         {:ok, key} <- episode_key([tenant, space, episode]) do
      Presence.change(key, kind == "control", channels.presence)
    end

    :ok
  end

  def notify(channel, payload, %{relay: channel} = channels) do
    with {:ok, [source, episode, frame]} <- JSON.decode(payload),
         false <- source == channels.source,
         {:ok, key} <- episode_key(episode) do
      Presence.relay(key, frame, channels.presence)
    end

    :ok
  end

  defp episode_key([tenant, space, episode]) do
    if Enum.all?([tenant, space, episode], &match?({:ok, _}, UUID.dump(&1))),
      do: {:ok, %EpisodeKey{tenant_id: tenant, space_id: space, episode_id: episode}},
      else: :error
  end

  defp episode_key(_invalid), do: :error
end
