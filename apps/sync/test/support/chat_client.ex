defmodule ChalkSync.ChatClient do
  @moduledoc "A person in a chat test: joins over a real socket, says things and waits for frames."

  import ExUnit.Assertions, only: [flunk: 1]

  alias ChalkSync.AgentCards.SocketCase
  alias ChalkSync.TestWSClient, as: Client

  def join(%{port: port, sender: sender}) do
    {:ok, client} = Client.connect(port, "/v1/sync")
    cursor = %{"after_sequence" => nil, "retained_floor_sequence" => nil}

    hello = %{
      "type" => "hello",
      "protocol" => 1,
      "token" => SocketCase.token(sender),
      "streams" =>
        Map.new(["control", "media", "presence", "requests"], &{&1, %{"cursor" => nil}}),
      "extensions" => [%{"name" => "collaboration_v2", "chat_cursor" => cursor}]
    }

    {welcome, client} = client |> Client.send_json(hello) |> await(&(&1["type"] == "welcome"))
    client = Client.acknowledge_recovery(client, welcome)
    {_complete, client} = await(client, &(&1["type"] == "recovery_complete"))
    client
  end

  def say(client, text) do
    message = %{"type" => "chat_send", "client_message_id" => id(text), "text" => text}
    Client.send_json(client, Map.put(message, "attachment_ids", []))
  end

  def result(client, text), do: await(client, &(&1["client_message_id"] == id(text)))
  def id(text), do: "chat-writes-" <> Base.encode16(text)

  # The next frame that fits. Frames of other kinds are skipped, but no answer to a message is.
  def await(client, wanted?) do
    {:json, frame, client} = Client.recv(client)

    cond do
      wanted?.(frame) -> {frame, client}
      frame["type"] == "chat_send_result" -> flunk("an unexpected answer: #{inspect(frame)}")
      true -> await(client, wanted?)
    end
  end
end
