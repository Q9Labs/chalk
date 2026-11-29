defmodule ChalkSync.Transport.Socket.AgentCards do
  @moduledoc "Per-socket agent_cards negotiation, commands and targeted delivery."

  alias ChalkSync.AgentCards
  alias ChalkSync.AgentCards.{Fanout, Protocol, Repository}
  alias ChalkSync.Observability
  alias ChalkSync.Transport.Socket.Frames

  def enter(%{agent_cards: true, identity: identity} = state) do
    case Fanout.subscribe(identity.episode, identity.participant_id) do
      :ok ->
        case Repository.snapshot(identity) do
          {:ok, snapshot} -> send(self(), {:agent_cards_frame, snapshot})
          _ -> :ok
        end

      _ ->
        :ok
    end

    state
  end

  def enter(state), do: state

  def handle({:agent_card_send, request_id, card}, %{phase: :live, agent_cards: true} = state) do
    {:ok, result} = AgentCards.send_card(state.identity, card)
    push(state, Map.put(result, "request_id", request_id))
  end

  def handle({:agent_card_respond, request_id, input}, %{phase: :live, agent_cards: true} = state) do
    {:ok, result} = AgentCards.respond(state.identity, input)
    push(state, Map.put(result, "request_id", request_id))
  end

  def handle(_frame, state), do: Frames.protocol_error(:agent_cards_not_negotiated, state)

  def frame(%{agent_cards: true} = state, frame), do: push(state, frame)
  def frame(state, _frame), do: {:ok, state}

  def leave(%{identity: identity}) when is_map(identity), do: Fanout.unsubscribe(identity.episode)
  def leave(_state), do: :ok

  defp push(state, frame) do
    unless Protocol.valid_server_frame?(frame),
      do: raise(ArgumentError, "invalid agent cards server frame")

    context = Observability.frame_fields(state.observability)
    {:push, {:text, JSON.encode!(Map.merge(frame, context))}, state}
  end
end
