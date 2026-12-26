defmodule ChalkSync.WhiteboardV1.Fanout do
  @moduledoc "Disposable local and Postgres whiteboard-v1 durable-head/access/transient fan-out."

  use GenServer

  require Logger

  alias ChalkSync.Contract.GeneratedWhiteboardV1
  alias ChalkSync.Database
  alias ChalkSync.Database.Listener
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.UUID
  alias ChalkSync.WhiteboardV1.SQL

  @head_channel SQL.head_channel()
  @cursor_channel GeneratedWhiteboardV1.metadata()["notifications"]["transientCursorChannel"]
  @access_channel SQL.access_channel()
  @server __MODULE__

  def start_link(options \\ []) do
    GenServer.start_link(__MODULE__, options, name: Keyword.get(options, :name, @server))
  end

  def channels, do: [@head_channel, @cursor_channel, @access_channel]

  def subscribe(%EpisodeKey{} = episode), do: :pg.join(group(episode), self())
  def unsubscribe(%EpisodeKey{} = episode), do: :pg.leave(group(episode), self())

  def broadcast_local(%EpisodeKey{} = episode, frame) do
    Enum.each(:pg.get_members(group(episode)), &send(&1, {:whiteboard_v1_frame, frame}))
    :ok
  end

  @doc "Payload for the access channel, notified in the transaction that changes who can draw."
  def access_payload(%EpisodeKey{} = episode),
    do: Enum.join([episode.tenant_id, episode.space_id, episode.episode_id], ":")

  def publish_cursor(%EpisodeKey{} = episode, frame, server \\ @server) do
    publish_transient(episode, frame, server)
  end

  def publish_transient(%EpisodeKey{} = episode, frame, server \\ @server) do
    broadcast_local(episode, frame)

    if Process.whereis(server),
      do: GenServer.cast(server, {:publish_transient, episode, frame}),
      else: :ok
  end

  @impl GenServer
  def init(options) do
    source_id = options |> Keyword.fetch!(:source_id) |> source_id()

    publisher = Keyword.get_lazy(options, :publisher, fn -> Database.connection_for(:notices) end)
    :ok = Listener.subscribe(channels(), Keyword.get(options, :listener, Listener))
    {:ok, %{publisher: publisher, source_id: source_id}}
  end

  @impl GenServer
  def handle_cast({:publish_transient, episode, frame}, state) do
    payload =
      JSON.encode!(%{
        "source_node" => state.source_id,
        "episode" => episode_map(episode),
        "frame" => frame
      })

    if byte_size(payload) <= 1_024 do
      # The connection is shared, and /readyz asks on it: a cursor nobody waits for must not hold it.
      case Postgrex.query(
             state.publisher,
             "select pg_notify('#{@cursor_channel}', $1)",
             [payload],
             timeout: 1_000
           ) do
        {:ok, _result} ->
          :ok

        {:error, reason} ->
          Logger.warning("whiteboard transient notification failed: #{inspect(reason)}")
      end
    end

    {:noreply, state}
  end

  @impl GenServer
  def handle_info({Listener, @head_channel, payload}, state) do
    case parse_head(payload) do
      {:ok, episode, scene_id, revision} ->
        Enum.each(
          :pg.get_members(group(episode)),
          &send(&1, {:whiteboard_v1_head, scene_id, revision})
        )

      :error ->
        Logger.warning("discarded malformed whiteboard-v1 head notification")
    end

    {:noreply, state}
  end

  def handle_info({Listener, @access_channel, payload}, state) do
    with [tenant_id, space_id, episode_id] <- String.split(payload, ":"),
         {:ok, episode} <-
           episode_key(%{
             "tenant_id" => tenant_id,
             "space_id" => space_id,
             "episode_id" => episode_id
           }) do
      Enum.each(:pg.get_members(group(episode)), &send(&1, :whiteboard_v1_access_changed))
    else
      _ -> Logger.warning("discarded malformed whiteboard-v1 access notification")
    end

    {:noreply, state}
  end

  def handle_info({Listener, @cursor_channel, payload}, state) do
    with {:ok,
          %{
            "source_node" => source_node,
            "episode" => episode,
            "frame" => frame
          }} <- JSON.decode(payload),
         false <- source_node == state.source_id,
         {:ok, episode_key} <- episode_key(episode) do
      if frame["type"] == "cursor", do: broadcast_local(episode_key, frame)
    else
      true -> :ok
      _ -> Logger.warning("discarded malformed whiteboard-v1 transient notification")
    end

    {:noreply, state}
  end

  def handle_info({Listener, _status}, state), do: {:noreply, state}

  defp parse_head(payload) do
    with [tenant_id, space_id, episode_id, scene_id, revision] <- String.split(payload, ":"),
         {:ok, episode} <-
           episode_key(%{
             "tenant_id" => tenant_id,
             "space_id" => space_id,
             "episode_id" => episode_id
           }),
         {:ok, _scene} <- UUID.dump(scene_id),
         {revision, ""} when revision >= 0 <- Integer.parse(revision) do
      {:ok, episode, String.downcase(scene_id), revision}
    else
      _ -> :error
    end
  end

  defp episode_key(%{
         "tenant_id" => tenant_id,
         "space_id" => space_id,
         "episode_id" => episode_id
       }) do
    with {:ok, _tenant} <- UUID.dump(tenant_id),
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

  defp episode_key(_episode), do: :error

  defp episode_map(episode),
    do: %{
      "tenant_id" => episode.tenant_id,
      "space_id" => episode.space_id,
      "episode_id" => episode.episode_id
    }

  defp source_id(value) when is_binary(value) do
    :crypto.hash(:sha256, value)
    |> Base.encode16(case: :lower)
  end

  defp group(episode), do: {__MODULE__, EpisodeKey.authority_key(episode)}
end
