defmodule ChalkSync.ScreenAnnotation.Fanout do
  @moduledoc """
  Committed layer invalidations and disposable cross-node presence.

  Each annotation surface runs one instance with its own channels and Presence server.
  """

  use GenServer

  alias ChalkSync.Database
  alias ChalkSync.Database.Listener
  alias ChalkSync.ScreenAnnotation.Presence
  alias ChalkSync.ScreenAnnotation.PresenceRelay
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.UUID

  @control_channel "chalk_screen_annotation"
  @presence_channel "chalk_annotation_presence"

  def child_spec(options) do
    name = Keyword.get(options, :name, __MODULE__)
    %{id: name, start: {__MODULE__, :start_link, [options]}}
  end

  def start_link(options),
    do: GenServer.start_link(__MODULE__, options, name: Keyword.get(options, :name, __MODULE__))

  def channels(options \\ []) do
    [
      Keyword.get(options, :control_channel, @control_channel),
      Keyword.get(options, :presence_channel, @presence_channel)
    ]
  end

  @impl true
  def init(options) do
    [control, relay] = channels(options)
    source = Keyword.fetch!(options, :source_id)
    presence = Keyword.get(options, :presence, Presence)
    publisher = Keyword.get_lazy(options, :publisher, fn -> Database.connection_for(:notices) end)

    :ok = Presence.watch_listener(presence)
    # A slow presence write must not delay access revocations, so it has a process of its own.
    {:ok, _relay} = PresenceRelay.start_link(publisher, source, relay, presence)
    :ok = Listener.subscribe([control, relay], Keyword.get(options, :listener, Listener))
    {:ok, %{source: source, presence: presence, control: control, relay: relay}}
  end

  @impl true
  def handle_info({Listener, status}, channels) do
    :ok = Presence.listener_status(status, channels.presence)
    {:noreply, channels}
  end

  def handle_info({Listener, channel, payload}, %{control: channel} = channels) do
    with [tenant, space, episode, kind] when kind in ["control", "marks"] <-
           String.split(payload, ":"),
         {:ok, key} <- episode_key([tenant, space, episode]) do
      Presence.change(key, kind == "control", channels.presence)
    end

    {:noreply, channels}
  end

  def handle_info({Listener, channel, payload}, %{relay: channel} = channels) do
    with {:ok, [source, episode, frame]} <- JSON.decode(payload),
         false <- source == channels.source,
         {:ok, key} <- episode_key(episode) do
      Presence.relay(key, frame, channels.presence)
    end

    {:noreply, channels}
  end

  defp episode_key([tenant, space, episode]) do
    if Enum.all?([tenant, space, episode], &match?({:ok, _}, UUID.dump(&1))),
      do: {:ok, %EpisodeKey{tenant_id: tenant, space_id: space, episode_id: episode}},
      else: :error
  end

  defp episode_key(_invalid), do: :error
end
