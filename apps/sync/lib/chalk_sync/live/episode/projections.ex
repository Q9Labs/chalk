defmodule ChalkSync.Live.Episode.Projections do
  @moduledoc """
  Presence and media projections of an Episode, and their reconciliation with the live set.
  """

  alias ChalkSync.Live.Projection
  alias ChalkSync.Stateholder

  @connection_qualities ["good", "weak", "poor"]

  defguard is_connection_quality(quality) when quality in @connection_qualities

  def presence_snapshot(state) do
    with {:ok, items, read_revision} <- presence_items(state),
         {:ok, projection, frames} <-
           reconcile_projection(:presence, state.presence_projection, items,
             # Someone this read already misses may still be in every client's roster, because the
             # event that takes them out is not sent yet. Shown as disconnected there, they would
             # look like they are reconnecting, so they go out once that event has.
             hold_departures: read_revision > state.delivered_revision
           ) do
      {:ok, %{state | presence_projection: projection}, frames}
    end
  end

  def replace_live_projections(state) do
    with {:ok, items, _read_revision} <- presence_items(state),
         {:ok, media_projection, media_frame} <- Projection.replace(:media, state.media_items),
         {:ok, presence_projection, presence_frame} <-
           Projection.replace(:presence, items) do
      next = %{
        state
        | media_projection: media_projection,
          presence_projection: presence_projection
      }

      {:ok, next, [media_frame, presence_frame]}
    end
  end

  def reconcile_projection(stream, projection, items, options \\ [])

  def reconcile_projection(stream, nil, items, _options) do
    case Projection.replace(stream, items) do
      {:ok, projection, frame} -> {:ok, projection, [frame]}
      {:error, reason} -> {:error, reason}
    end
  end

  def reconcile_projection(_stream, projection, items, options),
    do: Projection.reconcile(projection, items, options)

  defp presence_items(state) do
    case Stateholder.participant_devices(state.episode) do
      {:ok, seats} ->
        {:ok,
         Enum.map(seats, fn seat ->
           connected =
             Enum.any?(state.connections, fn {_socket, authority} ->
               authority.participant_id == seat.participant_id and
                 authority.generation == seat.generation
             end)

           %{
             "participant_id" => seat.participant_id,
             "state" => if(connected, do: "connected", else: "disconnected"),
             "speaking" => false,
             "active_speaker" => false,
             "admission_revision" => seat.admission_revision
           }
           |> put_known("identity_id", seat.identity_id)
           |> put_known("device_type", seat.device_type)
           |> put_known("device_kind", seat.device_kind)
           |> put_known("connection_quality", seat_quality(state, seat))
           |> put_focus(state, seat)
         end), read_revision(seats)}

      {:retryable, reason} ->
        {:error, reason}
    end
  end

  defp read_revision([]), do: 0
  defp read_revision([seat | _seats]), do: seat.control_revision

  defp put_focus(item, state, seat) do
    if seat.focus_enabled do
      item
      |> put_focus_state(state, seat)
      |> put_known("focus_step_away_reason", seat.step_away_reason)
      |> put_allowed(seat.focus_allowed)
    else
      item
    end
  end

  defp put_focus_state(item, state, seat) do
    tracked = seat.identity_kind != "agent" and "focus.exempt" not in (seat.capabilities || [])

    if tracked do
      reports =
        state.connections
        |> Enum.filter(fn {_socket, authority} ->
          authority.participant_id == seat.participant_id and
            authority.generation == seat.generation
        end)
        |> Enum.map(fn {socket, _authority} -> Map.get(state.app_states, socket) end)
        |> Enum.reject(&is_nil/1)

      case Enum.find(reports, &(&1.state == "active")) || List.first(reports) do
        nil ->
          item

        report ->
          item
          |> Map.put("focus_app_state", report.state)
          |> Map.put("focus_windowed", report.windowed)
      end
    else
      item
    end
  end

  defp put_allowed(item, true), do: Map.put(item, "focus_allowed", true)
  defp put_allowed(item, _allowed), do: item

  # Two sockets of one seat can report different tiers; the guests see the worse one.
  defp seat_quality(state, seat) do
    state.connections
    |> Enum.filter(fn {_socket, authority} ->
      authority.participant_id == seat.participant_id and authority.generation == seat.generation
    end)
    |> Enum.map(fn {socket, _authority} -> Map.get(state.connection_qualities, socket) end)
    |> Enum.reject(&is_nil/1)
    |> Enum.max_by(&Enum.find_index(@connection_qualities, fn tier -> tier == &1 end), fn ->
      nil
    end)
  end

  defp put_known(item, _key, nil), do: item
  defp put_known(item, key, value), do: Map.put(item, key, value)
end
