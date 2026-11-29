defmodule ChalkSync.Transport.Socket.Agents do
  @moduledoc "Per-socket agents negotiation, commands, resync and targeted delivery."

  alias ChalkSync.AgentCards
  alias ChalkSync.AgentCards.{Fanout, Protocol, Repository}
  alias ChalkSync.Observability
  alias ChalkSync.Transport.Socket.Frames
  alias ChalkSync.Transport.Socket.Lifecycle

  def enter(%{agents: true, identity: identity} = state) do
    with :ok <- Fanout.subscribe(identity.episode, identity.participant_id),
         {:ok, snapshot} <- Repository.snapshot(identity) do
      {snapshot, revisions} = split_snapshot(snapshot)
      {:ok, Map.put(state, :agents_card_revisions, revisions), [encode(state, snapshot)]}
    else
      _ -> {:error, state}
    end
  end

  def enter(state), do: {:ok, state, []}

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
    case Repository.snapshot(identity) do
      {:ok, snapshot} ->
        _reply = Fanout.resync_done(identity.episode, self(), generation)
        {snapshot, revisions} = split_snapshot(snapshot)
        push(Map.put(state, :agents_card_revisions, revisions), snapshot)

      _ ->
        Lifecycle.stop(state, 1012, "agent cards recovery required", :delivery_failure)
    end
  end

  def resync(state, _generation), do: {:ok, state}

  def leave(%{identity: identity}) when is_map(identity), do: Fanout.unsubscribe(identity.episode)
  def leave(_state), do: :ok

  defp split_snapshot(snapshot) do
    {revisions, frame} = Map.pop(snapshot, "_card_revisions", %{})
    {frame, revisions}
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
