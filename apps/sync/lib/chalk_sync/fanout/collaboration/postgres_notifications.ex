defmodule ChalkSync.Fanout.Collaboration.PostgresNotifications do
  @moduledoc """
  PostgreSQL `NOTIFY` publisher and strict notification decoder.

  `sync_chat_append` announces a chat message when it saves it: first the message, if it fits, then the
  durable watermark. Reaction notifications are transient, capped at one KiB, and contain the canonical
  server-stamped event.
  """

  @behaviour ChalkSync.Fanout.Collaboration.Transport

  alias ChalkSync.Contract.GeneratedV1
  alias ChalkSync.Database
  alias ChalkSync.Stateholder.EpisodeKey

  @message_channel "chalk_collaboration_messages"
  @head_channel "chalk_collaboration_heads"
  @transient_channel "chalk_collaboration_transient"
  @transient_payload_bytes 1_024
  @uuid ~r/\A[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z/i

  def channels, do: [@message_channel, @head_channel, @transient_channel]

  @impl true
  def publish_reaction(_adapter, %EpisodeKey{} = episode, event) do
    publish_transient(
      episode,
      if(event["type"] == "chat_reactions", do: "chat_reactions", else: "reaction"),
      event
    )
  end

  @impl true
  def publish_chat_read_receipt(_adapter, %EpisodeKey{} = episode, receipt) do
    publish_transient(episode, "chat_read_receipt", receipt)
  end

  defp publish_transient(episode, kind, event) do
    payload =
      encode_payload(%{
        "kind" => kind,
        "tenant_id" => episode.tenant_id,
        "space_id" => episode.space_id,
        "episode_id" => episode.episode_id,
        "event" => event
      })

    limit = if kind == "chat_reactions", do: 7_900, else: @transient_payload_bytes

    if byte_size(payload) <= limit,
      do: notify(episode, @transient_channel, payload),
      else: {:error, :payload_too_large}
  end

  @spec decode_notification(String.t(), binary()) ::
          {:ok, {atom(), EpisodeKey.t(), map()}}
          | {:error, :invalid_payload}
  def decode_notification(channel, payload)
      when channel in [@message_channel, @head_channel, @transient_channel] and is_binary(payload) do
    with {:ok, frame} <- JSON.decode(payload),
         {:ok, episode} <- decode_episode(frame),
         {:ok, kind, value} <- decode_value(channel, frame) do
      {:ok, {kind, episode, value}}
    else
      _ -> {:error, :invalid_payload}
    end
  end

  def decode_notification(_channel, _payload), do: {:error, :invalid_payload}

  defp decode_value(
         @message_channel,
         %{"kind" => "chat_message", "message" => %{"type" => "chat_message"} = message} = payload
       ) do
    if exact_keys?(payload, ["kind", "tenant_id", "space_id", "episode_id", "message"]) and
         GeneratedV1.valid_server_frame?(message),
       do: {:ok, :chat_message, message},
       else: {:error, :invalid_payload}
  end

  defp decode_value(
         @head_channel,
         %{
           "kind" => "chat_head",
           "head" => %{"head_sequence" => head, "retained_floor_sequence" => floor}
         } = payload
       )
       when is_nil(head) or is_binary(head) do
    value = %{
      "type" => "chat_head",
      "head_sequence" => head,
      "retained_floor_sequence" => floor
    }

    if exact_keys?(payload, ["kind", "tenant_id", "space_id", "episode_id", "head"]) and
         GeneratedV1.valid_server_frame?(value),
       do: {:ok, :chat_head, value},
       else: {:error, :invalid_payload}
  end

  defp decode_value(
         @transient_channel,
         %{"kind" => kind, "event" => event} = payload
       )
       when kind in ["reaction", "chat_read_receipt", "chat_reactions"] do
    decoded_kind =
      case kind do
        "reaction" -> :reaction
        "chat_reactions" -> :chat_reactions
        "chat_read_receipt" -> :chat_read_receipt
      end

    if exact_keys?(payload, ["kind", "tenant_id", "space_id", "episode_id", "event"]) and
         GeneratedV1.valid_server_frame?(event),
       do: {:ok, decoded_kind, event},
       else: {:error, :invalid_payload}
  end

  defp decode_value(_channel, _frame), do: {:error, :invalid_payload}

  defp decode_episode(%{
         "tenant_id" => tenant_id,
         "space_id" => space_id,
         "episode_id" => episode_id
       }) do
    if Enum.all?([tenant_id, space_id, episode_id], &(is_binary(&1) and &1 =~ @uuid)) do
      {:ok, %EpisodeKey{tenant_id: tenant_id, space_id: space_id, episode_id: episode_id}}
    else
      {:error, :invalid_payload}
    end
  end

  defp decode_episode(_frame), do: {:error, :invalid_payload}

  defp notify(episode, channel, payload) do
    case Postgrex.query(
           Database.connection(episode),
           "select pg_notify($1, $2)",
           [channel, payload],
           timeout: 2_000
         ) do
      {:ok, _result} -> :ok
      {:error, _reason} -> {:error, :dependency_unavailable}
    end
  rescue
    _exception -> {:error, :dependency_unavailable}
  catch
    :exit, _reason -> {:error, :dependency_unavailable}
  end

  defp encode_payload(payload), do: JSON.encode!(payload)

  defp exact_keys?(map, keys),
    do: map_size(map) == length(keys) and Enum.all?(keys, &is_map_key(map, &1))
end
