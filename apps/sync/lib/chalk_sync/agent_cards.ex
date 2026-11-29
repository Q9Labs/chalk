defmodule ChalkSync.AgentCards do
  @moduledoc "Agent card boundary: validation, durable writes and committed-notification fan-out."

  alias ChalkSync.AgentCards.{Fanout, RateLimit, Repository, Validation}
  alias ChalkSync.Stateholder.Identity

  def send_card(%Identity{} = identity, input) do
    with {:ok, card} <- Validation.validate_card(input),
         :ok <- RateLimit.admit_send(identity),
         {:ok, result} <- Repository.send_card(identity, card) do
      unsupported =
        result.addressed_participant_ids -- Fanout.connected_participants(identity.episode)

      if result.outcome == :committed, do: Fanout.publish_card(identity.episode, result.card)

      {:ok,
       %{
         "type" => "agent_card_send_result",
         "outcome" => "accepted",
         "card_id" => result.card["card_id"],
         "revision" => result.card["revision"],
         "unsupported_participant_ids" => unsupported
       }}
    else
      {:error, reason} -> rejected(:send, "agent_card_send_result", input, reason)
    end
  end

  def respond(%Identity{} = identity, input) do
    with {:ok, response_input} <- Validation.validate_response_input(input),
         :ok <- RateLimit.admit_response(identity),
         {:ok, result} <- Repository.respond(identity, response_input) do
      Fanout.publish_response(identity.episode, result.response, result.sender_participant_id)
      {:ok, %{"type" => "agent_card_respond_result", "outcome" => "accepted"}}
    else
      {:error, reason} -> rejected(:respond, "agent_card_respond_result", input, reason)
    end
  end

  defp rejected(kind, type, input, reason) do
    frame = %{"type" => type, "outcome" => "rejected", "error_code" => Atom.to_string(reason)}

    frame =
      if kind == :send do
        frame
        |> Map.put("card_id", if(is_map(input), do: input["card_id"], else: nil))
        |> Map.put("revision", if(is_map(input), do: input["revision"], else: nil))
      else
        frame
      end

    {:ok, frame}
  end
end
