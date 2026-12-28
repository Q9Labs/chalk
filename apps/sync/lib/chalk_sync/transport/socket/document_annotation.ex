defmodule ChalkSync.Transport.Socket.DocumentAnnotation do
  @moduledoc """
  Per-socket projection of the one Document page this client watches.

  The client names the page with `document_annotation_watch`, usually the page it
  shows, and gets that page's layer as a state frame, then its changes and live
  ink. A watched page that is not on the Stage, or not rendered yet, projects as
  a null state until it is.
  """

  alias ChalkSync.Contract.GeneratedScreenAnnotationV1, as: Schema
  alias ChalkSync.DocumentAnnotation
  alias ChalkSync.DocumentAnnotation.Repository
  alias ChalkSync.RecordedPointers
  alias ChalkSync.ScreenAnnotation.{Layer, Presence}
  alias ChalkSync.Transport.Socket.AnnotationProjection
  alias ChalkSync.Transport.Socket.Evidence
  alias ChalkSync.Transport.Socket.Frames

  @limits Schema.limits()
  @poll_ms 1_000
  @witness_ms 2_000
  @commands_per_second 24

  def enter(%{document_annotation: true, identity: identity} = state) do
    if DocumentAnnotation.enabled?(),
      do: :ok = Presence.join(identity.episode, identity.participant_id, presence())

    Process.send_after(self(), {:document_annotation, :tick}, @poll_ms)
    state
  end

  def enter(state), do: state

  def leave(%{document_annotation: true}), do: Presence.leave(presence())
  def leave(_state), do: :ok

  def handle(frame, %{phase: :live, document_annotation: true} = state) do
    cond do
      DocumentAnnotation.enabled?() ->
        handle_enabled(frame, state)

      # Keep the watched page, so turning annotation back on projects the page in view.
      frame["type"] == "document_annotation_watch" ->
        disabled(%{state | document_annotation_target: frame["target"]}, frame)

      true ->
        disabled(state, frame)
    end
  end

  def handle(_frame, state), do: Frames.protocol_error(:annotation_not_negotiated, state)

  defp handle_enabled(frame, state) do
    case frame["type"] do
      "document_annotation_watch" -> watch(frame["target"], state)
      "document_annotation_command" -> command(frame, state)
      "document_annotation_presence" -> update_presence(frame, state)
    end
  end

  @doc "Handles this surface's own messages: the poll tick, a stored change, and ready presence."
  def info(:tick, %{phase: :live, document_annotation: true} = state) do
    Process.send_after(self(), {:document_annotation, :tick}, @poll_ms)
    refresh(state, false)
  end

  def info(:changed, %{phase: :live, document_annotation: true} = state),
    do: refresh(state, false)

  def info(:presence_ready, %{phase: :live, document_annotation: true} = state) do
    if DocumentAnnotation.enabled?(), do: send_presence(state), else: disabled(state)
  end

  def info(_event, state), do: {:ok, state}

  # A watch is answered with a state frame. Past the command rate, the next tick answers it.
  defp watch(target, state) do
    {limited?, state} = spend(state)
    state = %{state | document_annotation_target: target}
    if limited?, do: {:ok, state}, else: refresh(state, true)
  end

  defp command(frame, state) do
    {limited?, state} = spend(state)

    result =
      if limited?,
        do: {:error, "rate_limited"},
        else: Repository.command(state.identity, frame)

    response = receipt(result)

    :telemetry.execute([:chalk, :sync, :document_annotation, :command], %{count: 1}, %{
      outcome: response["kind"]
    })

    state = Evidence.annotation_receipt(state, "document", frame, response)

    AnnotationProjection.push(state, [receipt_frame(frame["operation_id"], response)])
  end

  defp spend(state) do
    now = System.monotonic_time(:millisecond)
    recent = Enum.filter(state.document_annotation_commands, &(now - &1 < 1_000))

    if length(recent) >= @commands_per_second,
      do: {true, %{state | document_annotation_commands: recent}},
      else: {false, %{state | document_annotation_commands: [now | recent]}}
  end

  defp receipt_frame(operation_id, result),
    do: %{
      "type" => "document_annotation_receipt",
      "operation_id" => operation_id,
      "result" => result
    }

  defp receipt({:ok, result}), do: result

  defp receipt({:error, reason}) when is_binary(reason),
    do: %{"kind" => "rejected", "reason" => reason}

  defp receipt(_failure), do: %{"kind" => "rejected", "reason" => "invalid_state"}

  defp update_presence(frame, state) do
    now = System.system_time(:millisecond)
    witness = state.document_annotation_witness

    if matching?(witness, frame, now) and witness.can_draw do
      sample =
        Map.merge(frame, %{
          "author" => witness.author,
          "server_at_ms" => now,
          "expires_at_ms" => now + @limits["ephemeralTtlMs"]
        })

      page = Map.put(witness.target, "surface", "page")
      episode = state.identity.episode

      with :ok <- Presence.publish(sample, presence()),
           do: RecordedPointers.add_laser(episode, page, witness.author, frame["cursor"], now)
    end

    {:ok, state}
  end

  defp send_presence(state) do
    now = System.system_time(:millisecond)

    frames =
      Enum.filter(Presence.take(presence()), fn frame ->
        matching?(state.document_annotation_witness, frame, now) and
          (frame["expires_at_ms"] > now or (is_nil(frame["cursor"]) and is_nil(frame["draft"])))
      end)

    AnnotationProjection.push(state, frames)
  end

  defp refresh(state, forced?) do
    if DocumentAnnotation.enabled?(),
      do: project(Map.delete(state, :document_annotation_withdrawn), forced?),
      else: disabled(state)
  end

  defp project(state, forced?) do
    epoch = Presence.begin_refresh(state.identity, presence())
    target = state.document_annotation_target
    previous = state.document_annotation_witness

    case read(state.identity, target) do
      {:ok, actor, %{} = layer, now} ->
        access = Layer.access(layer, actor)

        witness = %{
          target: target,
          layer: layer.binding["layer_id"],
          fence: layer.fence,
          revision: layer.revision,
          access: access,
          until: now + @witness_ms,
          author: actor.author,
          can_draw: access["can_draw"]
        }

        case Presence.confirm(epoch, witness, presence()) do
          # An invalidation raced this read; its wake-up refreshes again. The expired
          # witness stops presence but keeps what this socket last sent to compare against.
          :stale ->
            {:ok, %{state | document_annotation_witness: previous && %{previous | until: 0}}}

          _confirmed ->
            frames = frames(previous, witness, layer, actor, now, forced?)
            AnnotationProjection.push(%{state | document_annotation_witness: witness}, frames)
        end

      _absent_or_failed ->
        _ = Presence.confirm(epoch, nil, presence())
        now = System.system_time(:millisecond)
        frames = if forced? or previous, do: [state_frame(target, nil, now)], else: []
        AnnotationProjection.push(%{state | document_annotation_witness: nil}, frames)
    end
  end

  defp read(_identity, nil), do: :none
  defp read(identity, target), do: Repository.read(identity, target)

  defp frames(previous, witness, layer, actor, now, forced?) do
    cond do
      forced? or rebased?(previous, witness) ->
        [state_frame(witness.target, Layer.snapshot(layer, actor), now)]

      previous.revision == witness.revision ->
        []

      previous.revision + 1 == witness.revision and is_map(layer.last_change) ->
        [change_frame(witness, layer.last_change, now)]

      true ->
        [state_frame(witness.target, Layer.snapshot(layer, actor), now)]
    end
  end

  # A new page, layer or access level needs a full state, not a change.
  defp rebased?(nil, _witness), do: true

  defp rebased?(previous, witness),
    do:
      Map.take(previous, [:target, :layer, :access]) !=
        Map.take(witness, [:target, :layer, :access])

  defp change_frame(witness, last_change, now) do
    change =
      if last_change["kind"] == "control",
        do: Map.put(last_change, "access", witness.access),
        else: last_change

    %{
      "type" => "document_annotation_changed",
      "layer_id" => witness.layer,
      "revision" => witness.revision,
      "fence" => witness.fence,
      "server_at_ms" => now,
      "change" => change
    }
  end

  defp state_frame(target, state, now),
    do: %{
      "type" => "document_annotation_state",
      "server_at_ms" => now,
      "target" => target,
      "state" => state
    }

  defp disabled(state, frame \\ nil)

  defp disabled(%{document_annotation_withdrawn: true} = state, frame) do
    {state, receipt} = disabled_receipt(state, frame)
    AnnotationProjection.push(state, receipt)
  end

  defp disabled(state, frame) do
    Presence.leave(presence())

    withdrawal =
      state_frame(nil, nil, System.system_time(:millisecond))
      |> Map.put("enabled", false)

    next =
      state
      |> Map.put(:document_annotation_withdrawn, true)
      |> Map.put(:document_annotation_witness, nil)

    {next, receipt} = disabled_receipt(next, frame)
    AnnotationProjection.push(next, [withdrawal | receipt])
  end

  defp disabled_receipt(
         state,
         %{"type" => "document_annotation_command", "operation_id" => id} = frame
       ) do
    response = receipt({:error, "not_active"})
    state = Evidence.annotation_receipt(state, "document", frame, response)
    {state, [receipt_frame(id, response)]}
  end

  defp disabled_receipt(state, _frame), do: {state, []}

  defp matching?(
         %{layer: layer, fence: fence, until: until},
         %{"layer_id" => layer, "fence" => fence},
         now
       ),
       do: now < until

  defp matching?(_witness, _frame, _now), do: false

  defp presence, do: DocumentAnnotation.presence()
end
