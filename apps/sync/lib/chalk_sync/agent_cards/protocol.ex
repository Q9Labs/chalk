defmodule ChalkSync.AgentCards.Protocol do
  @moduledoc "Wire shape boundary for the agent_cards extension."

  def decode(%{"type" => "agent_card_send", "request_id" => request_id, "card" => card} = frame)
      when is_binary(request_id) and map_size(frame) == 3 do
    {:extension, {:agent_card_send, request_id, card}}
  end

  def decode(
        %{
          "type" => "agent_card_respond",
          "request_id" => request_id,
          "card_id" => card_id,
          "revision" => revision,
          "action_id" => action_id,
          "values" => values
        } = frame
      )
      when is_binary(request_id) and is_binary(card_id) and is_integer(revision) and
             is_binary(action_id) and is_map(values) and map_size(frame) == 6 do
    {:extension,
     {:agent_card_respond, request_id,
      %{
        "card_id" => card_id,
        "revision" => revision,
        "action_id" => action_id,
        "values" => values
      }}}
  end

  def decode(%{"type" => type}) when type in ["agent_card_send", "agent_card_respond"], do: :error
  def decode(_frame), do: :base

  def valid_server_frame?(
        %{"type" => "agent_cards_snapshot", "cards" => cards, "responses" => responses} = frame
      ),
      do: map_size(frame) in 3..6 and is_list(cards) and is_list(responses)

  def valid_server_frame?(%{"type" => "agent_card", "card" => card} = frame),
    do: map_size(frame) in 2..5 and is_map(card)

  def valid_server_frame?(%{"type" => "agent_card_response", "response" => response} = frame),
    do: map_size(frame) in 2..5 and is_map(response)

  def valid_server_frame?(%{"type" => type, "outcome" => outcome} = frame)
      when type in ["agent_card_send_result", "agent_card_respond_result"] do
    outcome in ["accepted", "rejected"] and is_binary(frame["request_id"])
  end

  def valid_server_frame?(_frame), do: false
end
