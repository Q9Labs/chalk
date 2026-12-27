defmodule ChalkSync.Stateholder.Postgres.RecoveryReader do
  @moduledoc false

  alias ChalkSync.Database
  alias ChalkSync.Database.TransactionSettings
  alias ChalkSync.Episodes.Reducer
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.Stateholder.Identity
  alias ChalkSync.Stateholder.Postgres.Control
  alias ChalkSync.Stateholder.Postgres.JoinSeats
  alias ChalkSync.Stateholder.Postgres.ParticipantDetails
  alias ChalkSync.Stateholder.Postgres.Scope
  alias ChalkSync.Stateholder.Postgres.SQL.Recovery, as: SQL
  alias ChalkSync.Stateholder.Recovery

  @transaction_timeout_ms TransactionSettings.transaction_timeout_ms()
  @max_replay_events 2_048
  @max_replay_bytes 2 * 1024 * 1024
  @schema_version 1

  def page(%EpisodeKey{} = episode, after_revision, through_revision) do
    Database.guard(
      fn ->
        params = [
          Scope.uuid(episode.tenant_id),
          Scope.uuid(episode.episode_id),
          after_revision,
          through_revision
        ]

        case Postgrex.query(
               Database.connection(episode),
               SQL.read_recovery_page(),
               params,
               timeout: @transaction_timeout_ms
             ) do
          {:ok, %{rows: rows}} ->
            ParticipantDetails.overlay_page(
              Database.connection(episode),
              episode,
              Enum.map(rows, &Control.event_from_row/1)
            )

          {:error, _reason} ->
            {:retryable, :dependency_unavailable}
        end
      end,
      {:retryable, :dependency_unavailable}
    )
  end

  # Only an active Episode whose head is exactly the cursor is unchanged. Everything else, also a missing Episode,
  # takes the full read.
  def unchanged(%EpisodeKey{} = episode, cursor) do
    params =
      Scope.episode(episode) ++ [cursor.revision, cursor.state_schema_version, cursor.digest]

    Database.guard(
      fn ->
        case Postgrex.query(Database.connection(episode), SQL.head_unchanged(), params,
               timeout: @transaction_timeout_ms
             ) do
          {:ok, %{rows: [[true]]}} ->
            head = Map.take(cursor, [:revision, :state_schema_version, :digest])
            {:ok, %Recovery{mode: :up_to_date, head: head, snapshot: nil, events: []}}

          {:ok, %{rows: [[false]]}} ->
            :changed

          {:error, _reason} ->
            {:retryable, :dependency_unavailable}
        end
      end,
      {:retryable, :dependency_unavailable}
    )
  end

  def transaction(connection, %Identity{} = identity, cursor) do
    Postgrex.query!(connection, "set transaction isolation level repeatable read read only", [])

    with {:ok, control, status} <- read_control(connection, Scope.episode(identity.episode)),
         {:ok, state} <- Control.validate_fold(identity.episode, control) do
      result =
        case validate_recovery_identity(connection, identity, status) do
          :ok ->
            build_recovery(
              connection,
              identity.episode,
              state,
              status,
              cursor,
              identity.protocol_version
            )

          {:terminal, reason} ->
            terminal_recovery(state, reason)

          {:error, _reason} = error ->
            error
        end

      result
      |> Recovery.replay_if_ended(status)
      |> ParticipantDetails.overlay_recovery(connection, identity.episode)
    else
      {:error, reason} -> {:error, reason}
    end
  end

  def transaction(connection, %EpisodeKey{} = episode, cursor) do
    Postgrex.query!(connection, "set transaction isolation level repeatable read read only", [])
    params = Scope.episode(episode)

    with {:ok, control, status} <- read_control(connection, params),
         {:ok, state} <- Control.validate_fold(episode, control) do
      build_recovery(connection, episode, state, status, cursor, 1)
      |> ParticipantDetails.overlay_recovery(connection, episode)
    end
  end

  defp validate_recovery_identity(connection, identity, "ended") do
    case Postgrex.query!(connection, SQL.read_participant_status(), Scope.participant(identity)).rows do
      [[generation, "left", "episode_ended", joined_at]]
      when generation == identity.participant_generation and not is_nil(joined_at) ->
        if validate_admission_intent(connection, identity, "active") == :ok,
          do: :ok,
          else: {:terminal, :episode_ended}

      _ ->
        {:terminal, :episode_ended}
    end
  end

  defp validate_recovery_identity(_connection, _identity, status) when status != "active",
    do: {:terminal, :episode_ended}

  defp validate_recovery_identity(connection, identity, _status) do
    case Postgrex.query!(connection, SQL.read_participant_status(), Scope.participant(identity)).rows do
      [[generation, _status, _reason, _joined_at]]
      when generation != identity.participant_generation ->
        {:error, :stale_participant_generation}

      [[_generation, status, _reason, _joined_at]] when status in ["active", "joining"] ->
        validate_admission_intent(connection, identity, status)

      [[_generation, "leaving", _reason, _joined_at]] ->
        if JoinSeats.awaiting_entry?(connection, identity),
          do: validate_admission_intent(connection, identity, "leaving"),
          else: expired_entry(connection, identity)

      [[_generation, _status, _reason, _joined_at]] ->
        expired_entry(connection, identity)

      [] ->
        {:terminal, :participant_inactive}
    end
  end

  defp validate_admission_intent(
         _connection,
         %Identity{admission_lifecycle_intent_id: nil},
         status
       )
       when status in ["active", "leaving"],
       do: :ok

  defp validate_admission_intent(connection, identity, status) do
    params = Scope.participant(identity) ++ [Scope.uuid(identity.admission_lifecycle_intent_id)]

    case Postgrex.query!(connection, SQL.read_admission_intent(), params).rows do
      [["applied", _state, _valid]] when status in ["active", "leaving"] -> :ok
      [["pending", "pending", true]] when status == "joining" -> :ok
      [["pending", "pending", false]] when status == "joining" -> {:error, :entry_expired}
      [["pending", nil, nil]] when status == "joining" -> :ok
      _ -> {:error, :invalid_admission_intent}
    end
  end

  # A lease that ran out before entry is a timeout, not a departure or rejection.
  defp expired_entry(_connection, %Identity{admission_lifecycle_intent_id: nil}),
    do: {:terminal, :participant_inactive}

  defp expired_entry(connection, identity) do
    params = Scope.participant(identity) ++ [Scope.uuid(identity.admission_lifecycle_intent_id)]

    case Postgrex.query!(connection, SQL.read_admission_intent(), params).rows do
      [["superseded", "expired", _valid]] -> {:error, :entry_expired}
      _ -> {:terminal, :participant_inactive}
    end
  end

  defp read_control(connection, params) do
    case Postgrex.query!(connection, SQL.read_control_and_status(), params).rows do
      [[revision, folded_state, schema, digest, status]] when is_binary(status) ->
        {:ok,
         %{
           revision: revision,
           folded_state: folded_state,
           state_schema_version: schema,
           digest: digest
         }, status}

      _missing ->
        {:error, :episode_not_found}
    end
  end

  defp build_recovery(_connection, _episode, state, status, nil, protocol_version),
    do: snapshot_recovery(state, status, protocol_version)

  defp build_recovery(connection, episode, state, status, cursor, protocol_version)
       when is_map(cursor) do
    head = recovery_head(state)

    cond do
      cursor_matches_head?(cursor, head) ->
        %Recovery{mode: recovery_mode(status, :up_to_date), head: head, snapshot: nil, events: []}

      valid_replay_cursor?(connection, episode, cursor, head) ->
        replay_recovery(
          connection,
          episode,
          state,
          status,
          cursor.revision,
          head.revision,
          protocol_version
        )

      true ->
        snapshot_recovery(state, status, protocol_version)
    end
  end

  defp build_recovery(_connection, _episode, state, status, _cursor, protocol_version),
    do: snapshot_recovery(state, status, protocol_version)

  defp valid_replay_cursor?(connection, episode, cursor, head) do
    valid_shape =
      is_integer(cursor.revision) and cursor.revision >= 0 and cursor.revision < head.revision and
        cursor.state_schema_version == @schema_version and is_binary(cursor.digest)

    valid_shape and cursor_digest(connection, episode, cursor.revision) == cursor.digest
  end

  defp cursor_digest(_connection, episode, 0),
    do: episode.episode_id |> Reducer.new() |> Reducer.digest()

  defp cursor_digest(connection, episode, revision) do
    params = [Scope.uuid(episode.tenant_id), Scope.uuid(episode.episode_id), revision]

    case Postgrex.query!(connection, SQL.read_cursor_digest(), params).rows do
      [[digest]] -> digest
      [] -> nil
    end
  end

  defp replay_recovery(
         connection,
         episode,
         state,
         status,
         revision,
         head_revision,
         protocol_version
       ) do
    params = [
      Scope.uuid(episode.tenant_id),
      Scope.uuid(episode.episode_id),
      revision,
      head_revision
    ]

    [[event_count, encoded_bytes]] =
      Postgrex.query!(connection, SQL.replay_summary(), params).rows

    if event_count <= @max_replay_events and encoded_bytes <= @max_replay_bytes do
      %Recovery{
        mode: recovery_mode(status, :replay),
        head: recovery_head(state),
        snapshot: nil,
        events: [],
        replay_cursor: revision
      }
    else
      snapshot_recovery(state, status, protocol_version)
    end
  end

  defp snapshot_recovery(state, status, protocol_version) do
    %Recovery{
      mode: recovery_mode(status, :snapshot),
      head: recovery_head(state),
      snapshot: Reducer.snapshot(state, protocol_version),
      events: [],
      terminal_reason: if(status == "ended", do: :episode_ended)
    }
  end

  defp terminal_recovery(state, reason) do
    %Recovery{
      mode: :terminal,
      head: recovery_head(state),
      snapshot: nil,
      events: [],
      terminal_reason: reason
    }
  end

  defp recovery_mode("ended", _active_mode), do: :terminal
  defp recovery_mode(_status, active_mode), do: active_mode

  defp recovery_head(state) do
    %{
      revision: state.revision,
      state_schema_version: Reducer.state_schema_version(),
      digest: Reducer.digest(state)
    }
  end

  defp cursor_matches_head?(cursor, head) do
    cursor.revision == head.revision and
      cursor.state_schema_version == head.state_schema_version and cursor.digest == head.digest
  end
end
