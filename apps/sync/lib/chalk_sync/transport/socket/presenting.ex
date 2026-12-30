defmodule ChalkSync.Transport.Socket.Presenting do
  @moduledoc "Per-socket presenting projection, ordered independently from Sync control."

  alias ChalkSync.Observability
  alias ChalkSync.Presenting.{Availability, Fanout, Protocol, Repository}
  alias ChalkSync.Transport.Socket.Agents
  alias ChalkSync.Transport.Socket.Frames

  # Changes arrive by NOTIFY (Fanout), which also re-reads every socket whenever LISTEN reconnects, and
  # Availability flips invalidate every socket too. The poll only backstops a lost wakeup, so it is slow:
  # at 1 s it ran two queries per second for every socket, even in Episodes with no Documents.
  @poll_ms 30_000

  def enter(%{presenting: true, identity: identity} = state) do
    if Availability.enabled?() do
      Fanout.join(identity.episode)
      Process.send_after(self(), :presenting_tick, @poll_ms)
    end

    state
  end

  def enter(state), do: state

  def initial_snapshot(state), do: refresh(state, true)

  def handle(frame, %{phase: :live} = state) do
    cond do
      not Availability.enabled?() -> disabled(state, frame)
      state.presenting -> handle_negotiated(frame, state)
      true -> Frames.protocol_error(:presenting_not_negotiated, state)
    end
  end

  def handle(_frame, state), do: Frames.protocol_error(:presenting_not_negotiated, state)

  defp handle_negotiated(frame, state) do
    case frame["type"] do
      "presenting_state_request" -> refresh(state, true)
      "presenting_command" -> command(frame, state)
    end
  end

  def tick(%{phase: :live, presenting: true} = state) do
    Process.send_after(self(), :presenting_tick, @poll_ms)
    refresh(state, false)
  end

  def tick(state), do: {:ok, state}

  def changed(%{phase: :live, presenting: true} = state), do: refresh(state, false)
  def changed(state), do: {:ok, state}

  @doc "Reads again what an earlier read failed to show; the slow poll would leave the Stage behind for 30 seconds."
  def retry(state) do
    {forced?, state} = Map.pop(state, :presenting_retry, false)

    if match?(%{phase: :live, presenting: true}, state),
      do: refresh(state, forced?),
      else: {:ok, state}
  end

  def leave(%{identity: identity}) when is_map(identity), do: Fanout.leave(identity.episode)
  def leave(_state), do: :ok

  defp command(frame, state) do
    now = System.monotonic_time(:millisecond)
    recent = Enum.filter(state.presenting_commands, &(now - &1 < 1_000))

    result =
      if length(recent) >= 12 do
        {:error, "rate_limited"}
      else
        Repository.command(state.identity, frame)
      end

    response = receipt(result)
    observe_receipt(response)
    timestamps = if length(recent) < 12, do: [now | recent], else: recent

    push(%{state | presenting_commands: timestamps}, [
      %{
        "type" => "presenting_receipt",
        "operation_id" => frame["operation_id"],
        "result" => response
      }
    ])
  end

  # One event per rejection, tagged with its reason. The reasons are fixed code literals,
  # so the event carries no file names, document IDs or user data.
  @doc false
  def observe_receipt(%{"kind" => "rejected", "reason" => reason}) do
    :telemetry.execute([:chalk, :sync, :presenting, :rejection], %{count: 1}, %{
      outcome: :rejected,
      reason: reason
    })
  end

  def observe_receipt(_receipt), do: :ok

  defp receipt({:ok, result}), do: result

  defp receipt({:error, reason}) when is_binary(reason),
    do: %{"kind" => "rejected", "reason" => reason}

  defp receipt(_failure), do: %{"kind" => "rejected", "reason" => "invalid_state"}

  defp refresh(state, forced?) do
    if Availability.enabled?() do
      refresh_enabled(state, forced?)
    else
      disabled(state)
    end
  end

  defp refresh_enabled(state, forced?) do
    case Repository.read(state.identity) do
      {:ok, current} ->
        push_refresh(Map.delete(state, :presenting_failures), wire_state(current), forced?)

      _failure ->
        {:ok, read_again(state, forced?)}
    end
  end

  # One try waits at a time, and it still owes the full state when any failed read did.
  defp read_again(%{presenting_retry: owed?} = state, forced?),
    do: %{state | presenting_retry: owed? or forced?}

  defp read_again(state, forced?) do
    failures = Map.get(state, :presenting_failures, 0) + 1
    Process.send_after(self(), :presenting_retry, Agents.retry_delay(failures))
    Map.merge(state, %{presenting_retry: forced?, presenting_failures: failures})
  end

  defp push_refresh(state, wire, forced?) do
    previous = state.presenting_state

    cond do
      forced? -> push(%{state | presenting_state: wire}, [state_frame(wire)])
      previous != wire -> push(%{state | presenting_state: wire}, [change_frame(wire)])
      true -> {:ok, state}
    end
  end

  defp disabled(state, frame \\ nil) do
    frames =
      if Map.has_key?(state, :presenting_withdrawn) do
        []
      else
        [
          %{
            "type" => "presenting_state",
            "server_at_ms" => System.system_time(:millisecond),
            "enabled" => false,
            "state" => nil
          }
        ]
      end ++ disabled_receipt(frame)

    next =
      state
      |> Map.put(:presenting_withdrawn, true)
      |> Map.put(:presenting_state, nil)

    push(next, frames)
  end

  defp disabled_receipt(%{"type" => "presenting_command", "operation_id" => id}),
    do: [
      %{
        "type" => "presenting_receipt",
        "operation_id" => id,
        "result" => %{"kind" => "rejected", "reason" => "not_active"}
      }
    ]

  defp disabled_receipt(_frame), do: []

  defp wire_state(%{revision: revision, documents: documents}) do
    %{
      "revision" => revision,
      "documents" =>
        Enum.map(documents, fn document ->
          %{
            "document_id" => document.document_id,
            "presenter_id" => document.presenter_id,
            "page" => document.page,
            "zoom" => document.zoom,
            "view" => document.view,
            "started_at_ms" => document.started_at_ms
          }
        end)
    }
  end

  defp state_frame(state),
    do: %{
      "type" => "presenting_state",
      "server_at_ms" => System.system_time(:millisecond),
      "state" => state
    }

  defp change_frame(state),
    do: %{
      "type" => "presenting_changed",
      "server_at_ms" => System.system_time(:millisecond),
      "state" => state
    }

  defp push(state, frames) do
    Enum.each(frames, fn frame ->
      unless Protocol.valid_server_frame?(frame),
        do: raise(ArgumentError, "invalid presenting server frame")
    end)

    case frames do
      [] ->
        {:ok, state}

      _ ->
        # Extension frames follow the annotation shape: their own contract validates
        # them above, and they encode outside the base protocol's frame union.
        context = Observability.frame_fields(state.observability)
        {:push, Enum.map(frames, &{:text, JSON.encode!(Map.merge(&1, context))}), state}
    end
  end
end
