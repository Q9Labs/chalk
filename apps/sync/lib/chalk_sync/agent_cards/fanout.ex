defmodule ChalkSync.AgentCards.Fanout do
  @moduledoc "Bounded node-local targeted agent-card fan-out."
  use GenServer

  alias ChalkSync.AgentCards.Validation
  alias ChalkSync.Stateholder.EpisodeKey

  @channel "chalk_agents"
  def channel, do: @channel

  def start_link(options \\ []),
    do: GenServer.start_link(__MODULE__, options, name: Keyword.get(options, :name, __MODULE__))

  def subscribe(server \\ __MODULE__, %EpisodeKey{} = episode, participant_id, pid \\ self()),
    do: GenServer.call(server, {:subscribe, key(episode), pid, participant_id}, 1_000)

  def unsubscribe(server \\ __MODULE__, %EpisodeKey{} = episode, pid \\ self()),
    do: GenServer.call(server, {:unsubscribe, key(episode), pid}, 1_000)

  def connected_participants(server \\ __MODULE__, %EpisodeKey{} = episode),
    do: GenServer.call(server, {:connected, key(episode)}, 1_000)

  def resync_done(server \\ __MODULE__, %EpisodeKey{} = episode, pid, generation),
    do: GenServer.call(server, {:resync_done, key(episode), pid, generation}, 1_000)

  def publish_card(%EpisodeKey{} = episode, card),
    do:
      notify(episode, %{
        "kind" => "card",
        "card_id" => card["card_id"],
        "revision" => card["revision"]
      })

  def publish_private(%EpisodeKey{} = episode, message),
    do: notify(episode, %{"kind" => "private", "message_id" => message["message_id"]})

  def publish_response(%EpisodeKey{} = episode, response, _sender_participant_id) do
    notify(episode, %{
      "kind" => "response",
      "card_id" => response["card_id"],
      "revision" => response["revision"],
      "responder_participant_id" => response["responder_participant_id"]
    })
  end

  def deliver_card(server \\ __MODULE__, %EpisodeKey{} = episode, card),
    do: GenServer.cast(server, {:deliver_card, key(episode), card})

  def deliver_private(server \\ __MODULE__, %EpisodeKey{} = episode, message),
    do: GenServer.cast(server, {:deliver_private, key(episode), message})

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

        subscriber = %{
          participant_id: participant_id,
          resync_generation: nil,
          overflow_generation: 0
        }

        {:reply, :ok,
         %{
           state
           | episodes: Map.put(state.episodes, episode, Map.put(subscribers, pid, subscriber)),
             monitors: Map.put(state.monitors, monitor, {episode, pid})
         }}
    end
  end

  def handle_call({:unsubscribe, episode, pid}, _from, state),
    do: {:reply, :ok, remove(state, episode, pid)}

  def handle_call({:connected, episode}, _from, state) do
    ids =
      state.episodes
      |> Map.get(episode, %{})
      |> Map.values()
      |> Enum.map(& &1.participant_id)
      |> Enum.uniq()

    {:reply, ids, state}
  end

  def handle_call({:resync_done, episode, pid, generation}, _from, state) do
    subscriber = state.episodes |> Map.get(episode, %{}) |> Map.get(pid)

    if subscriber do
      {reply, subscriber} = finish_resync(pid, subscriber, generation)
      {:reply, reply, put_subscriber(state, episode, pid, subscriber)}
    else
      {:reply, :ok, state}
    end
  end

  @impl true
  def handle_cast({:deliver_card, episode, card}, state) do
    state =
      update_subscribers(state, episode, fn pid, subscriber ->
        if Validation.visible_to?(card, subscriber.participant_id),
          do: deliver(pid, subscriber, %{"type" => "agent_card", "card" => card}),
          else: subscriber
      end)

    {:noreply, state}
  end

  def handle_cast({:deliver_private, episode, message}, state) do
    parties = [message["from_participant_id"], message["to_participant_id"]]

    state =
      update_subscribers(state, episode, fn pid, subscriber ->
        if subscriber.participant_id in parties,
          do:
            deliver(pid, subscriber, %{"type" => "agent_private_message", "message" => message}),
          else: subscriber
      end)

    {:noreply, state}
  end

  def handle_cast({:deliver_response, episode, response, sender}, state) do
    responder = response["responder_participant_id"]

    state =
      update_subscribers(state, episode, fn pid, subscriber ->
        if subscriber.participant_id in [sender, responder],
          do:
            deliver(pid, subscriber, %{"type" => "agent_card_response", "response" => response}),
          else: subscriber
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

  defp finish_resync(_pid, subscriber, generation)
       when subscriber.overflow_generation == generation do
    {:ok, %{subscriber | resync_generation: nil}}
  end

  defp finish_resync(pid, subscriber, _generation) do
    generation = subscriber.overflow_generation
    send(pid, {:agents_resync, generation})
    {:rescheduled, %{subscriber | resync_generation: generation}}
  end

  defp update_subscribers(state, episode, fun) do
    subscribers =
      state.episodes
      |> Map.get(episode, %{})
      |> Map.new(fn {pid, subscriber} -> {pid, fun.(pid, subscriber)} end)

    if map_size(subscribers) == 0,
      do: state,
      else: %{state | episodes: Map.put(state.episodes, episode, subscribers)}
  end

  defp put_subscriber(state, episode, pid, subscriber) do
    subscribers = state.episodes |> Map.get(episode, %{}) |> Map.put(pid, subscriber)
    %{state | episodes: Map.put(state.episodes, episode, subscribers)}
  end

  defp deliver(pid, subscriber, frame) do
    case Process.info(pid, :message_queue_len) do
      {:message_queue_len, length} when length < 128 ->
        send(pid, {:agents_frame, frame})
        subscriber

      _ ->
        overflow(pid, subscriber)
    end
  end

  defp overflow(pid, subscriber) do
    generation = subscriber.overflow_generation + 1
    subscriber = %{subscriber | overflow_generation: generation}

    if is_nil(subscriber.resync_generation) do
      send(pid, {:agents_resync, generation})
      %{subscriber | resync_generation: generation}
    else
      subscriber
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
        Map.merge(value, %{
          "tenant_id" => episode.tenant_id,
          "space_id" => episode.space_id,
          "episode_id" => episode.episode_id
        })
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
