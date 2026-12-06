defmodule ChalkSync.Transport.Socket.Agents do
  @moduledoc "Per-socket agents negotiation, commands, resync and targeted delivery."

  alias ChalkSync.AgentCards
  alias ChalkSync.AgentCards.{Fanout, Protocol, Repository}
  alias ChalkSync.Observability
  alias ChalkSync.Transport.Socket.Frames

  @retry_base_ms 2_000
  @retry_max_ms 60_000

  # Cards never gate entering the call: the welcome leaves first and the snapshot follows from the mailbox. Until it
  # lands the client reports cards as connecting, and a failed read retries instead of closing the socket.
  def enter(%{agents: true} = state) do
    send(self(), {:agents_resync, :enter})
    state
  end

  def enter(state), do: state

  def handle({:agent_card_send, request_id, card}, %{phase: :live, agents: true} = state) do
    {:ok, result} = AgentCards.send_card(state.identity, card)
    result = Map.put(result, "request_id", request_id)
    state = observe_result(state, "send", result)
    push(state, result)
  end

  def handle({:agent_card_respond, request_id, input}, %{phase: :live, agents: true} = state) do
    {:ok, result} = AgentCards.respond(state.identity, input)
    result = Map.put(result, "request_id", request_id)
    state = observe_result(state, "respond", result)
    push(state, result)
  end

  def handle({:agent_private_send, request_id, input}, %{phase: :live, agents: true} = state) do
    {:ok, result} = AgentCards.send_private(state.identity, input)
    result = Map.put(result, "request_id", request_id)
    state = observe_result(state, "private_send", result)
    push(state, result)
  end

  def handle(_frame, state), do: Frames.protocol_error(:agents_not_negotiated, state)

  def info(:agents_frame, frame, state), do: frame(state, frame)
  def info(:agents_resync, generation, state), do: resync(state, generation)

  def frame(%{agents: true} = state, %{"type" => "agent_card", "card" => card} = frame) do
    revisions = Map.get(state, :agents_card_revisions, %{})
    revision = card["revision"] || 0

    if revision <= Map.get(revisions, card["card_id"], 0) do
      {:ok, state}
    else
      push(
        Map.put(state, :agents_card_revisions, Map.put(revisions, card["card_id"], revision)),
        frame
      )
    end
  end

  def frame(%{agents: true} = state, frame), do: push(state, frame)
  def frame(state, _frame), do: {:ok, state}

  def resync(%{agents: true, identity: identity} = state, generation) do
    with :ok <- subscribe(identity),
         {:ok, frames, revisions} <- Repository.snapshot(identity) do
      if generation != :enter, do: resync_done(identity, generation)

      state =
        state
        |> Map.put(:agents_card_revisions, revisions)
        |> Map.delete(:agents_resync_failures)

      {:push, Enum.map(frames, &encode(state, &1)), state}
    else
      _ ->
        failures = Map.get(state, :agents_resync_failures, 0) + 1
        Process.send_after(self(), {:agents_resync, generation}, retry_delay(failures))
        state = Map.put(state, :agents_resync_failures, failures)
        {:ok, observe_result(state, "snapshot", %{"outcome" => "unavailable"})}
    end
  end

  def resync(state, _generation), do: {:ok, state}

  @doc """
  The wait before the next snapshot read after `failures` failed in a row. It doubles up to a minute, and half of it
  is random, so the sockets of an Episode whose database reads fail spread their retries instead of arriving together.
  """
  @spec retry_delay(pos_integer(), (pos_integer() -> pos_integer())) :: pos_integer()
  def retry_delay(failures, uniform \\ &:rand.uniform/1) do
    capped = min(@retry_base_ms * Integer.pow(2, min(failures - 1, 5)), @retry_max_ms)
    half = div(capped, 2)
    half + uniform.(half)
  end

  def leave(%{agents: true, identity: identity}) when is_map(identity),
    do: safely(fn -> Fanout.unsubscribe(identity.episode) end)

  def leave(_state), do: :ok

  defp subscribe(identity),
    do: safely(fn -> Fanout.subscribe(identity.episode, identity.participant_id) end)

  defp resync_done(identity, generation),
    do: safely(fn -> Fanout.resync_done(identity.episode, self(), generation) end)

  # Fanout is a shared process; a slow or restarting one must cost this socket its cards, never the call.
  defp safely(call) do
    call.()
  catch
    :exit, _reason -> {:error, :unavailable}
  end

  defp observe_result(state, operation, result) do
    attributes = %{operation: operation, outcome: result["outcome"]}

    attributes =
      if result["outcome"] == "rejected",
        do: Map.put(attributes, :error_code, result["error_code"]),
        else: attributes

    observability = Observability.phase(state.observability, "sync.agents", attributes)
    %{state | observability: observability}
  end

  defp encode(state, frame) do
    unless Protocol.valid_server_frame?(frame),
      do: raise(ArgumentError, "invalid agent cards server frame")

    {:text, JSON.encode!(Map.merge(frame, Observability.frame_fields(state.observability)))}
  end

  defp push(state, frame), do: {:push, encode(state, frame), state}
end
