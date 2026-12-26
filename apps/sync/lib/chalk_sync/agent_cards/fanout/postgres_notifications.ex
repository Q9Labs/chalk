defmodule ChalkSync.AgentCards.Fanout.PostgresNotifications do
  @moduledoc "PostgreSQL committed agent-card notifications."
  use GenServer

  alias ChalkSync.AgentCards.{Fanout, Repository}
  alias ChalkSync.Database.Listener
  alias ChalkSync.Stateholder.EpisodeKey

  def start_link(options),
    do: GenServer.start_link(__MODULE__, options, name: Keyword.get(options, :name, __MODULE__))

  @impl true
  def init(options) do
    :ok = Listener.subscribe([Fanout.channel()], Keyword.get(options, :listener, Listener))
    {:ok, Keyword.get(options, :reader, Repository)}
  end

  @impl true
  def handle_info({Listener, :ready}, reader) do
    Fanout.resync_all()
    {:noreply, reader}
  end

  def handle_info({Listener, :offline}, reader), do: {:noreply, reader}

  def handle_info({Listener, _channel, payload}, reader) do
    payload
    |> decode()
    |> deliver(reader)

    {:noreply, reader}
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
