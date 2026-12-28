defmodule ChalkSync.Chat.Repository.Message do
  @moduledoc false

  alias ChalkSync.UUID

  def from_row([
        message_id,
        client_message_id,
        sequence,
        participant_id,
        display_name,
        text,
        created_at
      ]) do
    from_row([
      message_id,
      client_message_id,
      sequence,
      participant_id,
      display_name,
      text,
      created_at,
      []
    ])
  end

  def from_row([
        message_id,
        client_message_id,
        sequence,
        participant_id,
        display_name,
        text,
        created_at,
        attachments
      ]) do
    %{
      message_id: UUID.load!(message_id),
      client_message_id: client_message_id,
      sequence: Integer.to_string(sequence),
      participant_id: UUID.load!(participant_id),
      display_name: display_name,
      text: text,
      attachments: attachments(attachments),
      created_at: timestamp_to_iso8601(created_at)
    }
  end

  @doc "The message as the database wrote it for the clients."
  def from_wire(frame) do
    %{
      message_id: frame["message_id"],
      client_message_id: frame["client_message_id"],
      sequence: frame["sequence"],
      participant_id: frame["participant_id"],
      display_name: frame["display_name"],
      text: frame["text"],
      attachments: attachments(frame["attachments"]),
      created_at: frame["created_at"]
    }
  end

  @doc "A `chat_message` frame for a client that knows no reactions on it."
  def without_reactions(frame), do: Map.drop(frame, ["reactions", "reaction_revision"])

  def wire(message, version \\ 2) do
    frame = %{
      "type" => "chat_message",
      "message_id" => message.message_id,
      "client_message_id" => message.client_message_id,
      "sequence" => message.sequence,
      "participant_id" => message.participant_id,
      "display_name" => message.display_name,
      "text" => message.text,
      "created_at" => message.created_at,
      "reactions" => Map.get(message, :reactions, []),
      "reaction_revision" => Map.get(message, :reaction_revision, "0")
    }

    frame = if version == 2, do: frame, else: without_reactions(frame)

    Map.put(
      frame,
      "attachments",
      Enum.map(Map.get(message, :attachments, []), &wire_attachment/1)
    )
  end

  defp attachments(value) when is_list(value) do
    Enum.map(value, fn attachment ->
      %{
        attachment_id: attachment["attachment_id"],
        file_name: attachment["file_name"],
        mime_type: attachment["mime_type"],
        byte_length: attachment["byte_length"]
      }
    end)
  end

  defp attachments(_value), do: []

  defp wire_attachment(attachment) do
    %{
      "attachment_id" => attachment.attachment_id,
      "file_name" => attachment.file_name,
      "mime_type" => attachment.mime_type,
      "byte_length" => attachment.byte_length
    }
  end

  defp timestamp_to_iso8601(%DateTime{} = value) do
    value |> DateTime.truncate(:millisecond) |> DateTime.to_iso8601()
  end

  defp timestamp_to_iso8601(%NaiveDateTime{} = value) do
    value
    |> DateTime.from_naive!("Etc/UTC")
    |> DateTime.truncate(:millisecond)
    |> DateTime.to_iso8601()
  end
end
