defmodule ChalkSync.AgentCards.Protocol do
  @moduledoc "Wire shape boundary for the agents extension."

  alias ChalkSync.Contract.GeneratedV1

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

  def decode(
        %{
          "type" => "agent_private_send",
          "request_id" => request_id,
          "client_message_id" => client_message_id,
          "to_participant_id" => to_participant_id,
          "text" => text
        } = frame
      )
      when is_binary(request_id) and is_binary(client_message_id) and
             is_binary(to_participant_id) and is_binary(text) and map_size(frame) == 5 do
    {:extension,
     {:agent_private_send, request_id,
      %{
        "client_message_id" => client_message_id,
        "to_participant_id" => to_participant_id,
        "text" => text
      }}}
  end

  def decode(%{"type" => type})
      when type in ["agent_card_send", "agent_card_respond", "agent_private_send"], do: :error

  def decode(_frame), do: :base

  # Frame shapes come from the Sync contract, the same source the SDK's decoder is generated from.
  @server_frames GeneratedV1.metadata()["agents"]["serverFrames"]
                 |> Map.values()
                 |> Map.new(&{&1["type"], &1})

  def valid_server_frame?(%{"type" => type} = frame) do
    case {@server_frames[type], frame["outcome"]} do
      {%{"exactFields" => fields}, _outcome} -> exact?(frame, fields)
      {%{"acceptedFields" => fields}, "accepted"} -> exact?(frame, fields)
      {%{"rejectedFields" => fields}, "rejected"} -> exact?(frame, fields)
      _other -> false
    end
  end

  def valid_server_frame?(_frame), do: false

  defp exact?(frame, fields), do: Enum.sort(Map.keys(frame)) == Enum.sort(fields)
end
