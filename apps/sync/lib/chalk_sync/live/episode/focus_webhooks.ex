defmodule ChalkSync.Live.Episode.FocusWebhooks do
  @moduledoc """
  Durable Focus facts and participant.focus_changed emission for one live Episode.
  """

  alias ChalkSync.Stateholder
  alias ChalkSync.Webhooks.FocusProducer

  def sync_facts(state, emit?) do
    case Stateholder.participant_devices(state.episode) do
      {:ok, seats} ->
        Enum.reduce(seats, state, &sync_seat(&1, &2, emit?))

      {:retryable, _reason} ->
        state
    end
  end

  def produce_changed(state, authority, current) do
    produce_changed(
      state,
      authority,
      current,
      current.started_at_ms,
      fact(state, authority.participant_id),
      nil
    )
  end

  defp sync_seat(seat, state, emit?) do
    if tracked?(seat), do: sync_fact(state, seat, emit?), else: state
  end

  defp sync_fact(state, seat, emit?) do
    fact = fact_from_seat(seat)
    previous = Map.get(state.focus_facts, seat.participant_id, :uninitialized)

    cond do
      previous == :uninitialized ->
        put_in(state.focus_facts[seat.participant_id], fact)

      not emit? or previous == fact ->
        state

      true ->
        emit_fact_change(state, seat, fact)
    end
  end

  defp fact_from_seat(seat) do
    %{
      step_away_reason: seat.step_away_reason,
      other_tabs_allowed: seat.focus_allowed,
      transition_key: "#{seat.step_away_key}/#{seat.allowance_key}"
    }
  end

  defp emit_fact_change(state, seat, fact) do
    case current_report(state, seat) do
      nil ->
        put_in(state.focus_facts[seat.participant_id], fact)

      {socket, authority, report} ->
        transition_key =
          "focus_changed:#{seat.participant_id}:facts:#{fact.transition_key}"

        status =
          produce_changed(
            state,
            authority,
            report,
            System.system_time(:millisecond),
            fact,
            transition_key
          )

        record_fact_emission(state, seat, fact, socket, report, status)
    end
  end

  defp record_fact_emission(state, _seat, _fact, _socket, _report, :error), do: state

  defp record_fact_emission(state, seat, fact, socket, report, :inserted) do
    state
    |> put_in([Access.key(:focus_facts), seat.participant_id], fact)
    |> put_in([Access.key(:focus_webhooks), {socket, report.started_at_ms}], true)
  end

  defp record_fact_emission(state, seat, fact, _socket, _report, status)
       when status in [:duplicate, :unmatched] do
    put_in(state.focus_facts[seat.participant_id], fact)
  end

  defp produce_changed(state, authority, current, since_ms, fact, transition_key) do
    FocusProducer.produce(
      state.episode,
      %{
        id: authority.participant_id,
        identity_id: Map.get(authority, :identity_id),
        space_id: state.episode.space_id,
        episode_id: state.episode.episode_id,
        app_state: current.state,
        windowed: current.windowed,
        step_away_reason: fact.step_away_reason,
        other_tabs_allowed: fact.other_tabs_allowed,
        since: DateTime.from_unix!(since_ms, :millisecond)
      },
      transition_key
    )
  end

  defp fact(state, participant_id) do
    case Stateholder.participant_devices(state.episode) do
      {:ok, seats} ->
        seat = Enum.find(seats, &(&1.participant_id == participant_id))

        if seat do
          fact_from_seat(seat)
        else
          remembered_fact(state, participant_id)
        end

      {:retryable, _reason} ->
        remembered_fact(state, participant_id)
    end
  end

  defp remembered_fact(state, participant_id) do
    Map.get(state.focus_facts, participant_id, %{
      step_away_reason: nil,
      other_tabs_allowed: false,
      transition_key: "none/none"
    })
  end

  defp tracked?(seat) do
    seat.focus_enabled and seat.identity_kind != "agent" and
      "focus.exempt" not in (seat.capabilities || [])
  end

  defp current_report(state, seat) do
    reports =
      state.connections
      |> Enum.filter(fn {_socket, authority} ->
        authority.participant_id == seat.participant_id and
          authority.generation == seat.generation
      end)
      |> Enum.map(fn {socket, authority} ->
        {socket, authority, Map.get(state.app_states, socket)}
      end)
      |> Enum.reject(fn {_socket, _authority, report} -> is_nil(report) end)

    Enum.find(reports, fn {_socket, _authority, report} -> report.state == "active" end) ||
      List.first(reports)
  end
end
