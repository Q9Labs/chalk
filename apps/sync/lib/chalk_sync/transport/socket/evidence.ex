defmodule ChalkSync.Transport.Socket.Evidence do
  @moduledoc """
  The kernel records of a participant's v1 socket: when its seat went live in Sync, why the socket closed, and which
  annotation commands Sync refused.

  `ChalkSync.Obs.EvidenceSink` puts them in the Episode's telemetry outbox, so the API relay delivers them to the
  same Axiom dataset as the client's records and a reader can line up a seat's joins and drops on both sides. A
  socket whose token never named a seat has no Episode and no row.
  """

  alias ChalkSync.Obs
  alias ChalkSync.ScreenAnnotation.Protocol
  alias ChalkSync.Stateholder.Identity
  alias ChalkSync.Transport.Socket.Lifecycle
  alias ChalkSync.Transport.SocketClose

  @close_reasons ~w(normal client_closed timeout server_shutdown transport_error admission_rejected entry_timeout
    hello_timeout dependency_unavailable delivery_failure direct_limit permission_denied protocol_error invalid_token
    invalid_acknowledgement overloaded view_owner_restarted terminal_recovery ack_timeout)
  @phases ~w(awaiting_hello awaiting_attachment recovering live terminal draining)

  # A client may retry a refused command many times a second, and each record is a Postgres insert.
  @rejection_interval_ms 10_000

  @spec live(map()) :: :ok
  def live(%{identity: %Identity{} = identity} = state) do
    Obs.fact("sync.socket.live", seat(identity, state))
  end

  def live(_state), do: :ok

  @doc "Records why the socket closed, from the terminate reason and the close Sync chose, if any."
  @spec closed(map(), term()) :: :ok
  def closed(%{identity: %Identity{} = identity} = state, reason) do
    close = SocketClose.attributes(reason, state.terminal)
    heartbeat = Lifecycle.heartbeat_attributes(state)

    fields =
      identity
      |> seat(state)
      |> Map.merge(%{
        sync_close_reason: bounded(close.reason, @close_reasons),
        socket_phase: bounded(state.phase, @phases),
        socket_age_ms: heartbeat.socket_age_ms
      })
      |> put_present(:heartbeat_gap_ms, heartbeat.heartbeat_gap_ms)

    Obs.fact("sync.socket.closed", fields)
  end

  def closed(_state, _reason), do: :ok

  @doc """
  Records an annotation command Sync refused, from its receipt. The same refusal of the same command on this socket is
  recorded once per #{div(@rejection_interval_ms, 1_000)} seconds. The record never holds the mark.
  """
  @spec annotation_receipt(map(), String.t(), map(), map()) :: map()
  def annotation_receipt(
        %{identity: %Identity{} = identity} = state,
        surface,
        %{"command" => %{"kind" => command}} = frame,
        %{"kind" => "rejected", "reason" => reason}
      ) do
    now = System.monotonic_time(:millisecond)
    recorded = Map.get(state, :annotation_rejections, %{})
    key = {surface, command, reason}

    if now - Map.get(recorded, key, now - @rejection_interval_ms) >= @rejection_interval_ms do
      fields =
        identity
        |> seat(state)
        |> Map.merge(%{
          annotation_surface: surface,
          annotation_command: command,
          annotation_failure: reason
        })
        |> put_present(:layer_id, frame["layer_id"])
        |> put_present(:operation_skew_ms, operation_skew_ms(reason, frame))

      Obs.fact("sync.annotation.rejected", fields)
      Map.put(state, :annotation_rejections, Map.put(recorded, key, now))
    else
      state
    end
  end

  def annotation_receipt(state, _surface, _frame, _receipt), do: state

  defp operation_skew_ms("invalid_target", %{"operation_id" => id}),
    do: Protocol.operation_skew_ms(id, System.system_time(:millisecond))

  defp operation_skew_ms(_reason, _frame), do: nil

  defp seat(identity, state) do
    %{
      tenant_id: identity.episode.tenant_id,
      space_id: identity.episode.space_id,
      episode_id: identity.episode.episode_id,
      participant_id: identity.participant_id,
      generation: identity.participant_generation
    }
    |> put_present(:journey_id, journey_id(state))
  end

  defp journey_id(%{observability: %{journey_id: journey_id}})
       when is_binary(journey_id) and journey_id != "",
       do: journey_id

  defp journey_id(_state), do: nil

  defp bounded(value, known) do
    value = to_string(value)
    if value in known, do: value, else: "other"
  end

  defp put_present(map, _key, nil), do: map
  defp put_present(map, key, value), do: Map.put(map, key, value)
end
