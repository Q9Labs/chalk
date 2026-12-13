defmodule ChalkSync.Transport.Socket.Evidence do
  @moduledoc """
  The kernel records of a participant's v1 socket: when its seat went live in Sync and why the socket closed.

  `ChalkSync.Obs.EvidenceSink` puts them in the Episode's telemetry outbox, so the API relay delivers them to the
  same Axiom dataset as the client's records and a reader can line up a seat's joins and drops on both sides. A
  socket whose token never named a seat has no Episode and no row.
  """

  alias ChalkSync.Obs
  alias ChalkSync.Stateholder.Identity
  alias ChalkSync.Transport.Socket.Lifecycle
  alias ChalkSync.Transport.SocketClose

  @close_reasons ~w(normal client_closed timeout server_shutdown transport_error admission_rejected entry_timeout
    hello_timeout dependency_unavailable delivery_failure direct_limit permission_denied protocol_error invalid_token
    invalid_acknowledgement overloaded view_owner_restarted terminal_recovery ack_timeout)
  @phases ~w(awaiting_hello awaiting_attachment recovering live terminal draining)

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
