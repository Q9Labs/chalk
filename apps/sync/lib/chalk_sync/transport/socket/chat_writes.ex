defmodule ChalkSync.Transport.Socket.ChatWrites do
  @moduledoc """
  Saves the chat messages and chat reactions of one person, one after the other, in the order they were sent.

  Every try runs in a process of its own. A busy database therefore holds up this person's next messages and nothing
  else: the socket goes on with pings, mute, a raised hand, leaving, and what other people do.

  A database that had no time is asked again for five seconds, counted from the moment the frame arrived. So ten
  messages wait side by side, not one after the other. A real refusal is passed on at once.

  The frames wait in the state of the socket and are gone with it. Only a try that is under way ends by itself,
  because stopping it would close the connection that the whole class shares.
  """

  alias ChalkSync.Chat
  alias ChalkSync.Database.Patience
  alias ChalkSync.Transport.Socket.Collaboration
  alias ChalkSync.Transport.Socket.Lifecycle

  # As many requests as an SDK has under way at most.
  @waiting_limit 64

  # `waiting` starts with the write that is being tried. `status` is :idle, :trying, :turned_away (the try was, and is
  # about to end) or :pausing.
  defstruct waiting: [], status: :idle

  def add(name, input, %{chat_writes: %{waiting: waiting, status: status}} = state) do
    write = %{name: name, input: input, until: Patience.until()}

    cond do
      length(waiting) >= @waiting_limit -> refuse([write], :overloaded, state)
      status == :idle -> {:ok, try_first(state, [write])}
      true -> {:ok, put(state, waiting: waiting ++ [write])}
    end
  end

  @doc "What became of a try. A class that ended, or a socket that is leaving, has no more tries."
  def event(event, %{phase: phase, chat_writes: %{waiting: [_ | _]}} = state) when phase != :live,
    do: event(event, put(state, waiting: []))

  def event({:answer, %{"error_code" => "dependency_unavailable"}}, state) do
    {over, waiting} = Enum.split_with(state.chat_writes.waiting, &(&1.until <= now()))
    refuse(over, :dependency_unavailable, put(state, waiting: waiting, status: :turned_away))
  end

  def event({:answer, frame}, %{chat_writes: %{waiting: [write | waiting]}} = state) do
    state = observe(put(state, waiting: waiting), write, frame)
    Collaboration.enqueue_collaboration(frame, state)
  end

  def event({:answer, _frame}, state), do: {:ok, state}

  def event({:ended, reason}, state) when reason != :normal,
    do: Lifecycle.stop(state, 1012, "service restart", :dependency_unavailable)

  def event(_ended_or_again, %{chat_writes: %{waiting: []}} = state),
    do: {:ok, put(state, status: :idle)}

  def event({:ended, :normal}, %{chat_writes: %{status: :turned_away}} = state) do
    Process.send_after(self(), {:chat_write, :again}, Patience.pause_ms())
    {:ok, put(state, status: :pausing)}
  end

  def event(_ended_or_again, state), do: {:ok, try_first(state, state.chat_writes.waiting)}

  defp try_first(state, [write | _] = waiting) do
    %{identity: identity, collaboration_version: version, observability: observability} = state
    socket = self()

    spawn_monitor(fn ->
      {frame, tell_others} =
        write(write, identity, version: version, observability: observability)

      send(socket, {:chat_write, {:answer, frame}})
      tell_others.()
    end)

    put(state, waiting: waiting, status: :trying)
  end

  defp write(%{name: :chat_send, input: input}, identity, options),
    do: Chat.send_chat(identity, input, options)

  defp write(%{name: :chat_reaction_set, input: input}, identity, options),
    do: Chat.react(identity, input, options)

  defp refuse(writes, reason, state) do
    writes
    |> Enum.reduce_while({:ok, state}, fn write, {:ok, state} ->
      frame = Chat.refusal(write.name, write.input, reason)

      case Collaboration.buffer_collaboration(frame, observe(state, write, frame)) do
        {:ok, state} -> {:cont, {:ok, state}}
        stop -> {:halt, stop}
      end
    end)
    |> case do
      {:ok, state} -> Collaboration.push_collaboration(state)
      stop -> stop
    end
  end

  defp observe(state, %{name: name}, frame) do
    operation = if name == :chat_send, do: "chat.send", else: "chat.react"
    outcome = frame["error_code"] || frame["outcome"]
    Collaboration.observe_collaboration(state, operation, outcome)
  end

  defp put(state, changes), do: %{state | chat_writes: struct!(state.chat_writes, changes)}
  defp now, do: System.monotonic_time(:millisecond)
end
