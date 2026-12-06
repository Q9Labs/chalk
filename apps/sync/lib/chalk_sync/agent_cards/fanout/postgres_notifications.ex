defmodule ChalkSync.AgentCards.Fanout.PostgresNotifications do
  @moduledoc "PostgreSQL committed agent-card notifications."
  @behaviour Postgrex.SimpleConnection

  alias ChalkSync.AgentCards.{Fanout, Repository}
  alias ChalkSync.Database
  alias ChalkSync.Stateholder.EpisodeKey
  alias Postgrex.SimpleConnection

  def child_spec(options), do: %{id: __MODULE__, start: {__MODULE__, :start_link, [options]}}

  def start_link(options) do
    {:ok, opts} = Database.connection_options(Keyword.fetch!(options, :url))

    SimpleConnection.start_link(
      __MODULE__,
      Keyword.get(options, :reader, Repository),
      Keyword.merge(opts,
        name: Keyword.get(options, :name, __MODULE__),
        auto_reconnect: true,
        sync_connect: Keyword.get(options, :sync_connect, false)
      )
    )
  end

  @impl true
  def init(reader), do: {:ok, reader}
  @impl true
  def handle_connect(reader), do: {:query, "LISTEN #{Fanout.channel()}", reader}
  @impl true
  def handle_result([%{command: :listen}], reader) do
    Fanout.resync_all()
    {:noreply, reader}
  end

  def handle_result(%Postgrex.Error{} = error, _reader), do: raise(error)
  @impl true
  def handle_disconnect(reader), do: {:noreply, reader}

  @impl true
  def notify(channel, payload, reader) do
    if channel == Fanout.channel() do
      payload
      |> decode()
      |> deliver(reader)
    end

    :ok
  end

  defp decode(payload) do
    case JSON.decode(payload) do
      {:ok,
       %{"tenant_id" => tenant, "space_id" => space, "episode_id" => episode, "kind" => kind} =
           decoded}
      when kind in ["card", "response", "private"] ->
        {%EpisodeKey{tenant_id: tenant, space_id: space, episode_id: episode}, decoded}

      _ ->
        nil
    end
  end

  defp deliver(nil, _reader), do: :ok

  # The notification names a committed row; when reading it or the audience fails, the Episode's subscribers rebuild
  # from a fresh snapshot instead of losing the frame.
  defp deliver({episode, decoded}, reader) do
    with {:ok, record} <- read(reader, episode, decoded),
         {:ok, active} <- reader.active_participants(episode) do
      fan_out(episode, decoded, record, active)
    else
      {:retryable, _reason} -> Fanout.resync_episode(episode)
      _stale_or_gone -> :ok
    end
  end

  defp read(reader, episode, %{"kind" => "card"} = decoded) do
    with {:ok, card} <- reader.read_card(episode, decoded["card_id"]) do
      if card["revision"] == decoded["revision"], do: {:ok, card}, else: :superseded
    end
  end

  defp read(reader, episode, %{"kind" => "private"} = decoded),
    do: reader.read_private_message(episode, decoded["message_id"])

  defp read(reader, episode, %{"kind" => "response"} = decoded),
    do:
      reader.read_response(
        episode,
        decoded["card_id"],
        decoded["revision"],
        decoded["responder_participant_id"]
      )

  defp fan_out(episode, %{"kind" => "card"} = decoded, card, active),
    do: Fanout.deliver_card(Fanout, episode, card, decoded, active)

  defp fan_out(episode, %{"kind" => "private"}, message, active),
    do: Fanout.deliver_private(Fanout, episode, message, active)

  defp fan_out(episode, %{"kind" => "response"}, found, active),
    do:
      Fanout.deliver_response(
        Fanout,
        episode,
        found.response,
        found.sender_participant_id,
        active
      )
end
