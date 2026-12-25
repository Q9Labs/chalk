defmodule ChalkSync.Transport.Socket.CollaborationRequests do
  @moduledoc """
  What a live v1 client asks of the collaboration extension: reactions, chat messages, pages and read marks.
  """

  alias ChalkSync.Chat
  alias ChalkSync.Chat.Pagination
  alias ChalkSync.Reactions
  alias ChalkSync.Transport.Socket.ChatWrites
  alias ChalkSync.Transport.Socket.Collaboration
  alias ChalkSync.Transport.Socket.Frames

  @doc "A collaboration frame from the client: reaction, chat or read receipt."
  def client_frame(name, input, %{phase: :live, collaboration_negotiated: true} = state) do
    if offered?(name, state.collaboration_version),
      do: run(name, input, state),
      else: Frames.protocol_error(:collaboration_not_negotiated, state)
  end

  def client_frame(_name, _input, state),
    do: Frames.protocol_error(:collaboration_not_negotiated, state)

  defp offered?(:chat_read_set, version), do: version in [1, 2]
  defp offered?(:chat_reaction_set, version), do: version == 2
  defp offered?(_name, _version), do: true

  defp run(:reaction_send, input, %{identity: identity} = state) do
    with {:ok, frame} <- Reactions.send(identity, input, version: state.collaboration_version) do
      deliver(frame, "reaction.send", frame["outcome"], state)
    end
  end

  defp run(:chat_read_set, input, %{identity: identity} = state) do
    with {:ok, frame} <-
           Chat.mark_chat_read(identity, input, observability: state.observability) do
      deliver(frame, "chat.read", frame["outcome"], state)
    end
  end

  defp run(name, input, state) when name in [:chat_send, :chat_reaction_set],
    do: ChatWrites.add(name, input, state)

  defp run(:chat_page_request, input, %{identity: identity} = state) do
    case Pagination.read_chat_page(identity, input,
           version: state.collaboration_version,
           observability: state.observability
         ) do
      {:ok, frame} ->
        deliver(frame, "chat.page", frame["outcome"], state, :chat_page)

      {:error, reason} ->
        Frames.protocol_error(
          reason,
          Collaboration.observe_collaboration(state, "chat.page", "failed")
        )
    end
  end

  defp deliver(frame, operation, outcome, state, kind \\ :frame) do
    Collaboration.enqueue_collaboration(
      frame,
      Collaboration.observe_collaboration(state, operation, outcome),
      kind
    )
  end
end
