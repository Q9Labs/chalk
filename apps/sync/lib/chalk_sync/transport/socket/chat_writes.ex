defmodule ChalkSync.Transport.Socket.ChatWrites do
  @moduledoc """
  Saves the chat messages and chat reactions of one person, one after the other, in the order they were sent.

  They are written by a process of their own. A busy database therefore holds up this person's next messages and nothing
  else: the socket goes on with pings, mute, a raised hand, and what other people do.

  A database that had no time is asked again for five seconds, counted from the moment the frame arrived. So ten
  messages wait side by side, not one after the other. A real refusal is passed on at once.

  The writer outlives the socket until everything it was given is saved, because somebody who sends a message and closes
  the page has sent it. Leaving and ending the class are for the same reason not ahead of the messages that came before:
  who left can write no more, so those operations wait in the same line.
  """

  alias ChalkSync.Chat
  alias ChalkSync.Database.Patience
  alias ChalkSync.Transport.Socket.Collaboration
  alias ChalkSync.Transport.Socket.Commands
  alias ChalkSync.Transport.Socket.Lifecycle

  # As many requests as an SDK has under way at most.
  @waiting_limit 64
  @writers __MODULE__.Writers

  # A Sync that stops lets the messages have the time they were promised.
  @shutdown_ms 6_000

  # `waiting` counts what the writer still has to answer.
  defstruct writer: nil, waiting: 0

  def supervisor_child, do: {Task.Supervisor, name: @writers}

  def add(name, input, %{chat_writes: %{waiting: waiting}} = state)
      when waiting >= @waiting_limit,
      do: answer(name, Chat.refusal(name, input, :overloaded), state)

  def add(name, input, state) do
    %{identity: identity, collaboration_version: version, observability: observability} = state
    options = [version: version, observability: observability]
    {:ok, hand_over({name, input, identity, options, Patience.until()}, state)}
  end

  @doc "Runs an operation of this person, after the messages they sent before it."
  def operation(operation, %{phase: :live, chat_writes: %{waiting: waiting}} = state)
      when waiting > 0,
      do: {:ok, hand_over({:operation, operation, state.identity, state.observability}, state)}

  def operation(operation, state), do: Commands.operation(operation, state)

  def event({:answer, name, frame}, state), do: answer(name, frame, answered(state))

  def event({:operation, operation, decision}, state),
    do: Commands.decided(operation, decision, answered(state))

  # Nobody knows what became of the messages it had, so the client connects again and asks.
  def event({:ended, _reason}, state),
    do: Lifecycle.stop(state, 1012, "service restart", :dependency_unavailable)

  defp answered(state), do: update_in(state.chat_writes.waiting, &(&1 - 1))

  defp hand_over(work, %{chat_writes: %{writer: nil}} = state) do
    socket = self()

    {:ok, writer} =
      Task.Supervisor.start_child(@writers, fn -> start_writing(socket) end,
        shutdown: @shutdown_ms
      )

    Process.monitor(writer)
    hand_over(work, put_in(state.chat_writes.writer, writer))
  end

  defp hand_over(work, %{chat_writes: %{writer: writer}} = state) do
    send(writer, {:write, work})
    update_in(state.chat_writes.waiting, &(&1 + 1))
  end

  defp answer(name, frame, state) do
    operation = if name == :chat_send, do: "chat.send", else: "chat.react"
    outcome = frame["error_code"] || frame["outcome"]
    state = Collaboration.observe_collaboration(state, operation, outcome)
    Collaboration.enqueue_collaboration(frame, state)
  end

  defp start_writing(socket) do
    Process.flag(:trap_exit, true)
    Process.monitor(socket)
    write_all(socket, :infinity)
  end

  # Once the socket is gone or Sync stops, only what is already there is left to do.
  defp write_all(socket, wait) do
    receive do
      {:write, work} ->
        write(work, socket)
        write_all(socket, wait)

      {:DOWN, _monitor, :process, ^socket, _reason} ->
        write_all(socket, 0)

      {:EXIT, _supervisor, _reason} ->
        write_all(socket, 0)
    after
      wait -> :ok
    end
  end

  defp write({:operation, operation, identity, observability}, socket) do
    decision = Commands.decide(operation, identity, observability)
    send(socket, {:chat_write, {:operation, operation, decision}})
  end

  defp write({name, input, identity, options, until}, socket) do
    {frame, tell_others} =
      with {:error, reason} <- save_until(until, name, identity, input, options),
           do: {Chat.refusal(name, input, reason), fn -> :ok end}

    send(socket, {:chat_write, {:answer, name, frame}})
    tell_others.()
  end

  defp save_until(until, name, identity, input, options) do
    if until > System.monotonic_time(:millisecond),
      do: Patience.run(fn -> save(name, identity, input, options) end, until),
      else: {:error, :dependency_unavailable}
  end

  defp save(name, identity, input, options) do
    written =
      case name do
        :chat_send -> Chat.send_chat(identity, input, options)
        :chat_reaction_set -> Chat.react(identity, input, options)
      end

    with {%{"error_code" => "dependency_unavailable"}, _nothing} <- written,
         do: {:error, :dependency_unavailable}
  end
end
