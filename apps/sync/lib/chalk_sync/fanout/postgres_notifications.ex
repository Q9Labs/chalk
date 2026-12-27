defmodule ChalkSync.Fanout.PostgresNotifications do
  @moduledoc """
  Disposable PostgreSQL committed-head hints for node-local coordinators.

  Notifications never carry event payloads and are not required for
  correctness. A reconnect or dropped hint is healed by each coordinator's
  periodic authoritative recovery read.
  """

  use GenServer

  require Logger

  alias ChalkSync.Chat
  alias ChalkSync.Database.Listener
  alias ChalkSync.Episodes.Coordinator
  alias ChalkSync.Fanout.Collaboration
  alias ChalkSync.Fanout.Collaboration.PostgresNotifications, as: CollaborationNotifications
  alias ChalkSync.Operations.Handover
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.Stateholder.Postgres.SQL.Control, as: ControlSQL
  alias ChalkSync.Telemetry
  alias ChalkSync.UUID

  @channel ControlSQL.head_channel()
  # Raised by an API migration, so this module is the only Sync reader of the name.
  @publication_channel "chalk_media_publications"
  @handover_channel Handover.Notice.channel()
  @collaboration_channels CollaborationNotifications.channels()
  @chat_head_tries 10
  @chat_head_retry_ms 1_000

  def start_link(options \\ []) do
    name = Keyword.get(options, :name, __MODULE__)
    GenServer.start_link(__MODULE__, options, name: name)
  end

  @spec health(GenServer.server()) :: map()
  def health(server \\ __MODULE__), do: GenServer.call(server, :health)

  def channels,
    do: [@channel, @publication_channel, @handover_channel | @collaboration_channels]

  @impl GenServer
  def init(options) do
    :ok = Listener.subscribe(channels(), Keyword.get(options, :listener, Listener))
    {:ok, %{received_count: 0, malformed_count: 0, last_received_at_ms: nil}}
  end

  @impl GenServer
  def handle_call(:health, _from, state) do
    {:reply, Map.take(state, [:received_count, :malformed_count, :last_received_at_ms]), state}
  end

  @impl GenServer
  def handle_info({Listener, @publication_channel, payload}, state) do
    case parse_publication_payload(payload) do
      {:ok, episode} ->
        Coordinator.publication_observed(episode)
        Telemetry.execute([:fanout, :notification], %{}, %{outcome: :valid})

        {:noreply,
         %{
           state
           | received_count: state.received_count + 1,
             last_received_at_ms: System.monotonic_time(:millisecond)
         }}

      :error ->
        Telemetry.execute([:fanout, :notification], %{}, %{outcome: :malformed})
        Logger.warning("discarded malformed media publication notification")
        {:noreply, %{state | malformed_count: state.malformed_count + 1}}
    end
  end

  def handle_info({Listener, @channel, payload}, state) do
    case parse_payload(payload) do
      {:ok, episode, revision} ->
        Telemetry.execute([:fanout, :notification], %{}, %{outcome: :valid})
        Coordinator.hint(episode, revision)

        {:noreply,
         %{
           state
           | received_count: state.received_count + 1,
             last_received_at_ms: System.monotonic_time(:millisecond)
         }}

      :error ->
        Telemetry.execute([:fanout, :notification], %{}, %{outcome: :malformed})
        Logger.warning("discarded malformed sync head notification")
        {:noreply, %{state | malformed_count: state.malformed_count + 1}}
    end
  end

  def handle_info({Listener, channel, payload}, state)
      when channel in @collaboration_channels do
    case Chat.handle_fanout_notification(channel, payload) do
      :ok ->
        {:noreply,
         %{
           state
           | received_count: state.received_count + 1,
             last_received_at_ms: System.monotonic_time(:millisecond)
         }}

      {:error, :invalid_payload} ->
        Logger.warning("discarded malformed space-action notification")
        {:noreply, %{state | malformed_count: state.malformed_count + 1}}
    end
  end

  def handle_info({Listener, @handover_channel, payload}, state) do
    case parse_publication_payload(payload) do
      {:ok, episode} -> Handover.heard(episode)
      :error -> Handover.heard(payload)
    end

    {:noreply, state}
  end

  # Notifications sent while nobody listened are gone, so without this a quiet class would miss its last chat
  # message until somebody says something else. The listener can be back before the connection of a class is.
  def handle_info({Listener, :ready}, state),
    do: handle_info({:chat_heads, Collaboration.episodes(), @chat_head_tries}, state)

  def handle_info({:chat_heads, episodes, tries}, state) when episodes != [] and tries > 0 do
    server = self()

    {:ok, _task} =
      Task.Supervisor.start_child(ChalkSync.CommandTaskSupervisor, fn ->
        unread = Chat.announce_heads(episodes)
        Process.send_after(server, {:chat_heads, unread, tries - 1}, @chat_head_retry_ms)
      end)

    {:noreply, state}
  end

  def handle_info({:chat_heads, _episodes, _tries}, state), do: {:noreply, state}

  def handle_info({Listener, :offline}, state), do: {:noreply, state}

  defp parse_payload(payload) do
    with [tenant_id, space_id, episode_id, encoded_revision] <- String.split(payload, ":"),
         {:ok, _tenant} <- UUID.dump(tenant_id),
         {:ok, _space} <- UUID.dump(space_id),
         {:ok, _episode} <- UUID.dump(episode_id),
         {revision, ""} when revision >= 0 <- Integer.parse(encoded_revision) do
      {:ok,
       %EpisodeKey{
         tenant_id: String.downcase(tenant_id),
         space_id: String.downcase(space_id),
         episode_id: String.downcase(episode_id)
       }, revision}
    else
      _ -> :error
    end
  end

  defp parse_publication_payload(payload) do
    with [tenant_id, space_id, episode_id] <- String.split(payload, ":"),
         {:ok, _tenant} <- UUID.dump(tenant_id),
         {:ok, _space} <- UUID.dump(space_id),
         {:ok, _episode} <- UUID.dump(episode_id) do
      {:ok,
       %EpisodeKey{
         tenant_id: String.downcase(tenant_id),
         space_id: String.downcase(space_id),
         episode_id: String.downcase(episode_id)
       }}
    else
      _ -> :error
    end
  end
end
