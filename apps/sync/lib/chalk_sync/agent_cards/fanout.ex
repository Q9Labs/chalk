defmodule ChalkSync.AgentCards.Fanout do
  @moduledoc "Bounded node-local targeted agent-card fan-out."
  use GenServer
  alias ChalkSync.AgentCards.Validation
  alias ChalkSync.Stateholder.EpisodeKey

  @channel "chalk_agent_cards"
  def channel, do: @channel

  def start_link(options \\ []),
    do: GenServer.start_link(__MODULE__, options, name: Keyword.get(options, :name, __MODULE__))

  def subscribe(server \\ __MODULE__, %EpisodeKey{} = episode, participant_id, pid \\ self()),
    do: GenServer.call(server, {:subscribe, key(episode), pid, participant_id}, 1_000)

  def unsubscribe(server \\ __MODULE__, %EpisodeKey{} = episode, pid \\ self()),
    do: GenServer.call(server, {:unsubscribe, key(episode), pid}, 1_000)

  def connected_participants(server \\ __MODULE__, %EpisodeKey{} = episode),
    do: GenServer.call(server, {:connected, key(episode)}, 1_000)

  def publish_card(server \\ __MODULE__, %EpisodeKey{} = episode, card) do
    deliver_card(server, episode, card)

    notify(episode, %{
      "kind" => "card",
      "card_id" => card["card_id"],
      "revision" => card["revision"]
    })
  end

  def publish_response(
        server \\ __MODULE__,
        %EpisodeKey{} = episode,
        response,
        sender_participant_id
      ) do
    deliver_response(server, episode, response, sender_participant_id)

    notify(episode, %{
      "kind" => "response",
      "card_id" => response["card_id"],
      "revision" => response["revision"],
      "responder_participant_id" => response["responder_participant_id"]
    })
  end

  def deliver_card(server \\ __MODULE__, %EpisodeKey{} = episode, card),
    do: GenServer.cast(server, {:deliver_card, key(episode), card})

  def deliver_response(server \\ __MODULE__, %EpisodeKey{} = episode, response, sender),
    do: GenServer.cast(server, {:deliver_response, key(episode), response, sender})

  @impl true
  def init(_options), do: {:ok, %{episodes: %{}, monitors: %{}}}

  @impl true
  def handle_call({:subscribe, episode, pid, participant_id}, _from, state) do
    subscribers = Map.get(state.episodes, episode, %{})

    cond do
      Map.has_key?(subscribers, pid) ->
        {:reply, :ok, state}

      map_size(state.episodes) >= 4_096 and subscribers == %{} ->
        {:reply, {:error, :overloaded}, state}

      map_size(subscribers) >= 1_024 ->
        {:reply, {:error, :overloaded}, state}

      true ->
        monitor = Process.monitor(pid)

        {:reply, :ok,
         %{
           state
           | episodes:
               Map.put(state.episodes, episode, Map.put(subscribers, pid, participant_id)),
             monitors: Map.put(state.monitors, monitor, {episode, pid})
         }}
    end
  end

  def handle_call({:unsubscribe, episode, pid}, _from, state),
    do: {:reply, :ok, remove(state, episode, pid)}

  def handle_call({:connected, episode}, _from, state) do
    ids = state.episodes |> Map.get(episode, %{}) |> Map.values() |> Enum.uniq()
    {:reply, ids, state}
  end

  @impl true
  def handle_cast({:deliver_card, episode, card}, state) do
    episode
    |> subscribers(state)
    |> Enum.each(fn {pid, participant_id} ->
      if Validation.visible_to?(card, participant_id),
        do: send_if_bounded(pid, %{"type" => "agent_card", "card" => card})
    end)

    {:noreply, state}
  end

  def handle_cast({:deliver_response, episode, response, sender}, state) do
    responder = response["responder_participant_id"]

    episode
    |> subscribers(state)
    |> Enum.each(fn {pid, participant_id} ->
      if participant_id in [sender, responder],
        do: send_if_bounded(pid, %{"type" => "agent_card_response", "response" => response})
    end)

    {:noreply, state}
  end

  @impl true
  def handle_info({:DOWN, monitor, :process, _pid, _reason}, state) do
    case Map.pop(state.monitors, monitor) do
      {{episode, pid}, monitors} ->
        {:noreply, remove(%{state | monitors: monitors}, episode, pid, false)}

      {nil, _} ->
        {:noreply, state}
    end
  end

  defp subscribers(episode, state), do: Map.get(state.episodes, episode, %{})

  defp send_if_bounded(pid, frame) do
    case Process.info(pid, :message_queue_len) do
      {:message_queue_len, length} when length < 128 -> send(pid, {:agent_cards_frame, frame})
      _ -> :ok
    end
  end

  defp remove(state, episode, pid, demonitor? \\ true) do
    subscribers = Map.get(state.episodes, episode, %{}) |> Map.delete(pid)

    episodes =
      if map_size(subscribers) == 0,
        do: Map.delete(state.episodes, episode),
        else: Map.put(state.episodes, episode, subscribers)

    {monitor, monitors} =
      case Enum.find(state.monitors, fn {_monitor, value} -> value == {episode, pid} end) do
        nil -> {nil, state.monitors}
        {found, _} -> {found, Map.delete(state.monitors, found)}
      end

    if demonitor? and monitor, do: Process.demonitor(monitor, [:flush])
    %{state | episodes: episodes, monitors: monitors}
  end

  defp notify(episode, value) do
    payload =
      JSON.encode!(
        Map.merge(value, %{"tenant_id" => episode.tenant_id, "episode_id" => episode.episode_id})
      )

    case Postgrex.query(
           ChalkSync.Database.connection(episode),
           "select pg_notify($1,$2)",
           [@channel, payload],
           timeout: 1_000
         ) do
      {:ok, _} -> :ok
      _ -> {:error, :dependency_unavailable}
    end
  rescue
    _ -> {:error, :dependency_unavailable}
  catch
    :exit, _ -> {:error, :dependency_unavailable}
  end

  defp key(episode), do: {String.downcase(episode.tenant_id), String.downcase(episode.episode_id)}
end
