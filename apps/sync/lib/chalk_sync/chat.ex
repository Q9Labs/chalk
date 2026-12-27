defmodule ChalkSync.Chat do
  @moduledoc "Durable Space chat commands and collaboration_v1 negotiation."
  alias ChalkSync.Chat.Collaborators
  alias ChalkSync.Chat.Input
  alias ChalkSync.Chat.Negotiation
  alias ChalkSync.Chat.Repository.Message
  alias ChalkSync.Fanout.Collaboration
  alias ChalkSync.Fanout.Collaboration.PostgresNotifications
  alias ChalkSync.Stateholder.Identity
  @head_retry_ms 1_000
  @type options :: [repository: module(), fanout: GenServer.server(), observability: term()]

  @typedoc "The answer for the sender, and what tells the others, to be called once the sender has that answer."
  @type written :: {map(), (-> term())}

  @spec send_chat(Identity.t(), map(), options()) :: written()
  def send_chat(identity, input, options \\ [])

  def send_chat(
        %Identity{} = identity,
        %{client_message_id: client_message_id, text: text} = input,
        options
      )
      when is_binary(client_message_id) and is_binary(text) and is_list(options) do
    repository = Collaborators.repository(options)
    message = Map.put_new(input, :attachment_ids, [])

    case repository.append(identity, message) do
      {:ok, %{message: message} = saved} ->
        frame = %{
          "type" => "chat_send_result",
          "client_message_id" => client_message_id,
          "outcome" => "accepted",
          "message" => Message.wire(message, Keyword.get(options, :version, 2))
        }

        {frame, fn -> tell_others(saved, repository, identity, options) end}

      {:error, reason} ->
        refused(:chat_send, input, reason)
    end
  end

  def send_chat(%Identity{}, input, _options), do: refused(:chat_send, input, :invalid_payload)

  @spec react(Identity.t(), map(), options()) :: written()
  def react(%Identity{} = identity, input, options \\ []) do
    repository = Collaborators.repository(options)

    case repository.react(identity, input) do
      {:ok, state} ->
        frame = %{
          "type" => "chat_reaction_result",
          "request_id" => input.request_id,
          "outcome" => "accepted",
          "state" => state
        }

        fanout = Collaborators.fanout(options)
        {frame, fn -> Collaboration.publish_chat_reactions(fanout, identity.episode, state) end}

      {:error, reason} ->
        refused(:chat_reaction_set, input, reason)
    end
  end

  @spec refusal(:chat_send | :chat_reaction_set, term(), atom()) :: map()
  def refusal(:chat_send, input, reason) do
    %{
      "type" => "chat_send_result",
      "client_message_id" =>
        if(is_map(input), do: Map.get(input, :client_message_id, ""), else: ""),
      "outcome" => "rejected",
      "error_code" => Input.error_code(reason)
    }
  end

  def refusal(:chat_reaction_set, input, reason) do
    %{
      "type" => "chat_reaction_result",
      "request_id" => input.request_id,
      "outcome" => "rejected",
      "error_code" => Input.error_code(reason)
    }
  end

  defp refused(name, input, reason), do: {refusal(name, input, reason), fn -> :ok end}

  @spec mark_chat_read(Identity.t(), map(), options()) :: {:ok, map()}
  def mark_chat_read(identity, input, options \\ [])

  def mark_chat_read(
        %Identity{} = identity,
        %{request_id: request_id, sequence: sequence},
        options
      )
      when is_binary(request_id) and is_binary(sequence) and is_list(options) do
    repository = Collaborators.repository(options)

    with :ok <- Input.validate_operation_id(request_id),
         {:ok, result} <- repository.mark_read(identity, sequence) do
      receipt = Negotiation.receipt_frame(result.receipt)

      if result.outcome == :advanced do
        Collaboration.publish_chat_read_receipt(
          Collaborators.fanout(options),
          identity.episode,
          receipt
        )
      end

      {:ok,
       receipt
       |> Map.put("type", "chat_read_result")
       |> Map.put("request_id", request_id)
       |> Map.put("outcome", "accepted")}
    else
      {:error, reason} ->
        {:ok,
         %{
           "type" => "chat_read_result",
           "request_id" => request_id,
           "outcome" => "rejected",
           "error_code" => Input.error_code(reason)
         }}
    end
  end

  def mark_chat_read(%Identity{}, input, _options) do
    request_id =
      if is_map(input) do
        Map.get(input, :request_id, "")
      else
        ""
      end

    {:ok,
     %{
       "type" => "chat_read_result",
       "request_id" => request_id,
       "outcome" => "rejected",
       "error_code" => "invalid_payload"
     }}
  end

  @spec unsubscribe(Identity.t(), pid()) :: :ok
  def unsubscribe(%Identity{} = identity, socket) when is_pid(socket) do
    Collaboration.unsubscribe(Collaboration, identity.episode, socket)
  end

  @spec unsubscribe(Identity.t(), pid(), options()) :: :ok
  def unsubscribe(%Identity{} = identity, socket, options)
      when is_pid(socket) and is_list(options) do
    Collaboration.unsubscribe(Collaborators.fanout(options), identity.episode, socket)
  end

  @spec handle_fanout_notification(String.t(), binary()) :: :ok | {:error, :invalid_payload}
  def handle_fanout_notification(channel, payload) do
    with {:ok, {kind, episode, frame}} <-
           PostgresNotifications.decode_notification(channel, payload) do
      Collaboration.accept_external(Collaboration, kind, episode, frame)
    end
  end

  @doc """
  Tells the people here how far the chat of their class is. Notifications sent while nobody listened are gone,
  so without this a quiet class would miss its last message until somebody says something else.
  """
  @spec announce_heads(options()) :: :ok
  def announce_heads(options \\ []) do
    options |> Collaborators.fanout() |> Collaboration.episodes() |> announce_heads(options, 10)
  end

  defp announce_heads([], _options, _tries), do: :ok
  defp announce_heads(_episodes, _options, 0), do: :ok

  defp announce_heads(episodes, options, tries) do
    unread =
      Enum.reject(episodes, fn episode ->
        case Collaborators.repository(options).head(episode) do
          {:ok, head} ->
            frame = Collaboration.chat_head_frame(head)
            fanout = Collaborators.fanout(options)
            :ok == Collaboration.accept_external(fanout, :chat_head, episode, frame)

          {:error, _reason} ->
            false
        end
      end)

    # The listener can be back before the connection of a class is.
    if unread != [], do: Process.sleep(@head_retry_ms)
    announce_heads(unread, options, tries - 1)
  end

  # The database told every other Sync when it saved the message. This tells the people here even when
  # its notifications do not arrive.
  defp tell_others(%{message: message, head: head}, _repository, identity, options),
    do:
      Collaboration.publish_chat_message(
        Collaborators.fanout(options),
        identity.episode,
        Message.wire(message),
        head
      )

  # An earlier try saved this message, so its head has to be read.
  defp tell_others(saved, repository, identity, options) do
    with {:ok, head} <- repository.head(identity.episode),
         do: tell_others(Map.put(saved, :head, head), repository, identity, options)
  end
end
