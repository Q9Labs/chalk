defmodule ChalkSync.AgentCards do
  @moduledoc "Agent card boundary: validation, durable writes and committed-notification fan-out."

  alias ChalkSync.AgentCards.{Fanout, RateLimit, Repository, Validation}
  alias ChalkSync.Chat.Postgres.Input, as: ChatInput
  alias ChalkSync.Stateholder.Identity
  alias ChalkSync.UUID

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

  def send_private(%Identity{} = identity, input) do
    with :ok <- validate_private_input(input),
         :ok <- RateLimit.admit_private(identity),
         {:ok, result} <- Repository.send_private(identity, input) do
      if result.outcome == :committed,
        do: Fanout.publish_private(identity.episode, result.message)

      {:ok,
       %{
         "type" => "agent_private_send_result",
         "outcome" => "accepted",
         "message" => result.message,
         "recipient_unsupported" =>
           input["to_participant_id"] not in Fanout.connected_participants(identity.episode)
       }}
    else
      {:error, reason} ->
        {:ok,
         %{
           "type" => "agent_private_send_result",
           "outcome" => "rejected",
           "error_code" => Atom.to_string(reason)
         }}
    end
  end

  defp validate_private_input(input) when is_map(input) do
    valid =
      is_binary(input["to_participant_id"]) and is_binary(input["client_message_id"]) and
        is_binary(input["text"]) and input["text"] != "" and
        match?({:ok, _}, UUID.dump(input["client_message_id"])) and
        match?({:ok, _}, UUID.dump(input["to_participant_id"])) and
        ChatInput.validate_text(input["text"]) == :ok

    if valid, do: :ok, else: {:error, :invalid_payload}
  end

  defp validate_private_input(_input), do: {:error, :invalid_payload}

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
