defmodule ChalkSync.Stateholder.Postgres.CommandPersistence do
  @moduledoc false

  alias ChalkSync.CanonicalJSON
  alias ChalkSync.Episodes.Reducer
  alias ChalkSync.Stateholder.Decision
  alias ChalkSync.Stateholder.Postgres.Control
  alias ChalkSync.Stateholder.Postgres.FaultHooks
  alias ChalkSync.Stateholder.Postgres.Scope
  alias ChalkSync.Stateholder.Postgres.SQL.Command, as: SQL
  alias ChalkSync.UUID
  alias ChalkSync.WhiteboardV1.Fanout, as: WhiteboardFanout
  alias ChalkSync.WhiteboardV1.SQL, as: WhiteboardSQL

  @max_event_bytes 32 * 1024

  def append_control_change(
        connection,
        identity,
        command,
        event,
        state,
        event_bytes,
        receipt_bytes
      ) do
    insert_event(connection, identity, command, event, event_bytes)
    update_command_product(connection, identity, event)
    update_control(connection, identity, state, event_bytes, receipt_bytes)
  end

  def reject(connection, identity, command, reason) do
    receipt_bytes = receipt_bytes(command, :rejected, reason, nil, nil)

    Postgrex.query!(connection, SQL.insert_rejected_receipt(), [
      Scope.uuid(identity.episode.tenant_id),
      Scope.uuid(identity.episode.episode_id),
      Scope.uuid(identity.participant_id),
      identity.participant_generation,
      command.id,
      command.fingerprint,
      receipt_command_name(command),
      Atom.to_string(reason)
    ])

    case Postgrex.query!(connection, SQL.increment_rejected_receipt_capacity(), [
           Scope.uuid(identity.episode.tenant_id),
           Scope.uuid(identity.episode.space_id),
           Scope.uuid(identity.episode.episode_id),
           receipt_bytes
         ]).rows do
      [[_revision]] ->
        FaultHooks.command(:after_receipt_insert, identity, command)
        %Decision{command_id: command.id, result: :rejected, reason: reason}

      [] ->
        Postgrex.rollback(connection, {:retryable, :overloaded})
    end
  end

  def commit(connection, identity, command, event, state) do
    event_id = UUID.generate()
    digest = Reducer.digest(state)
    stored_event = Control.stored_event(event, event_id, command.id, digest)
    event_bytes = Control.encoded_event_bytes(stored_event)
    receipt_bytes = receipt_bytes(command, :committed, nil, event_id, event.revision, digest)

    if event_bytes > @max_event_bytes do
      Postgrex.rollback(connection, {:retryable, :overloaded})
    end

    update_command_product(connection, identity, event)
    commit_change(connection, identity, command, stored_event, state, event_bytes, receipt_bytes)
    FaultHooks.command(:after_receipt_insert, identity, command)

    %Decision{
      command_id: command.id,
      result: :committed,
      delivery: :original,
      event_id: event_id,
      revision: event.revision,
      state_digest: digest,
      event: stored_event
    }
  end

  defp insert_event(connection, identity, command, event, event_bytes) do
    Postgrex.query!(connection, SQL.insert_event(), [
      Scope.uuid(identity.episode.tenant_id),
      Scope.uuid(identity.episode.space_id),
      Scope.uuid(identity.episode.episode_id),
      Scope.uuid(event.event_id),
      event.base_revision,
      event.revision,
      event.name,
      event.payload,
      Scope.uuid(identity.participant_id),
      identity.participant_generation,
      command.id,
      event.schema_version,
      event.resulting_state_digest,
      event_bytes
    ])
  end

  defp update_control(connection, identity, state, event_bytes, receipt_bytes) do
    params = control_params(identity, state, event_bytes, receipt_bytes)

    case Postgrex.query!(connection, SQL.update_committed_control(), params).rows do
      [[revision]] when revision == state.revision -> :ok
      [] -> Postgrex.rollback(connection, {:retryable, :overloaded})
    end
  end

  # The event, control row, receipt and head notification in one statement, so the sender waits for one.
  defp commit_change(connection, identity, command, event, state, event_bytes, receipt_bytes) do
    params =
      control_params(identity, state, event_bytes, receipt_bytes) ++
        [
          Scope.uuid(event.event_id),
          event.base_revision,
          event.name,
          event.payload,
          Scope.uuid(identity.participant_id),
          identity.participant_generation,
          command.id,
          event.schema_version,
          command.fingerprint,
          receipt_command_name(command),
          Control.head_payload(identity.episode, event.revision)
        ]

    case Postgrex.query!(connection, SQL.commit_change(), params).rows do
      [[revision, _notified]] when revision == state.revision -> :ok
      [] -> Postgrex.rollback(connection, {:retryable, :overloaded})
    end
  end

  defp control_params(identity, state, event_bytes, receipt_bytes) do
    [
      Scope.uuid(identity.episode.tenant_id),
      Scope.uuid(identity.episode.space_id),
      Scope.uuid(identity.episode.episode_id),
      state.revision,
      Reducer.snapshot(state),
      Reducer.state_schema_version(),
      Reducer.digest(state),
      Reducer.snapshot_bytes(state),
      event_bytes,
      receipt_bytes
    ]
  end

  def satisfy(connection, identity, command, state) do
    digest = Reducer.digest(state)
    receipt_bytes = receipt_bytes(command, :satisfied, nil, nil, state.revision, digest)

    Postgrex.query!(connection, SQL.insert_satisfied_receipt(), [
      Scope.uuid(identity.episode.tenant_id),
      Scope.uuid(identity.episode.episode_id),
      Scope.uuid(identity.participant_id),
      identity.participant_generation,
      command.id,
      command.fingerprint,
      receipt_command_name(command),
      state.revision,
      digest
    ])

    case Postgrex.query!(connection, SQL.increment_satisfied_receipt_capacity(), [
           Scope.uuid(identity.episode.tenant_id),
           Scope.uuid(identity.episode.space_id),
           Scope.uuid(identity.episode.episode_id),
           receipt_bytes
         ]).rows do
      [[revision]] when revision == state.revision ->
        FaultHooks.command(:after_receipt_insert, identity, command)

        %Decision{
          command_id: command.id,
          result: :satisfied,
          delivery: :original,
          revision: state.revision,
          state_digest: digest
        }

      [] ->
        Postgrex.rollback(connection, {:retryable, :overloaded})
    end
  end

  defp update_command_product(connection, identity, %{name: "role_assigned"} = event) do
    product_update!(
      connection,
      SQL.update_participant_role(),
      Scope.episode(identity.episode) ++
        [Scope.uuid(event.payload["participant_id"]), event.payload["role"]]
    )

    # A role change can make someone a host or stop them being one, which
    # changes who can draw on the board.
    Postgrex.query!(connection, WhiteboardSQL.notify_access(), [
      WhiteboardFanout.access_payload(identity.episode)
    ])

    :ok
  end

  defp update_command_product(connection, identity, %{name: "focus_step_away_set"} = event) do
    episode_params = Scope.episode(identity.episode)
    participant_id = Scope.uuid(event.payload["participant_id"])

    Postgrex.query!(
      connection,
      "update episode_focus_step_aways set ended_at=now() where tenant_id=$1 and space_id=$2 and episode_id=$3 and participant_id=$4 and ended_at is null",
      episode_params ++ [participant_id]
    )

    Postgrex.query!(
      connection,
      "insert into episode_focus_step_aways (tenant_id,space_id,episode_id,participant_id,actor_participant_id,id,reason) values ($1,$2,$3,$4,$5,$6,$7)",
      episode_params ++
        [
          participant_id,
          Scope.uuid(identity.participant_id),
          Scope.uuid(ChalkSync.UUID.generate()),
          event.payload["reason"]
        ]
    )

    :ok
  end

  defp update_command_product(connection, identity, %{name: "focus_step_away_cleared"} = event) do
    Postgrex.query!(
      connection,
      "update episode_focus_step_aways set ended_at=now() where tenant_id=$1 and space_id=$2 and episode_id=$3 and participant_id=$4 and ended_at is null",
      Scope.episode(identity.episode) ++ [Scope.uuid(event.payload["participant_id"])]
    )

    :ok
  end

  defp update_command_product(connection, identity, %{name: "focus_allowance_opened"} = event) do
    episode_params = Scope.episode(identity.episode)

    Postgrex.query!(
      connection,
      "update episode_focus_allow_windows set ended_at=now() where tenant_id=$1 and space_id=$2 and episode_id=$3 and ended_at is null and ends_at > now()",
      episode_params
    )

    Postgrex.query!(
      connection,
      "insert into episode_focus_allow_windows (tenant_id,space_id,episode_id,actor_participant_id,id,ends_at) values ($1,$2,$3,$4,$5,now() + ($6 || ' minutes')::interval)",
      episode_params ++
        [
          Scope.uuid(identity.participant_id),
          Scope.uuid(ChalkSync.UUID.generate()),
          Integer.to_string(event.payload["minutes"])
        ]
    )

    :ok
  end

  defp update_command_product(connection, identity, %{name: "focus_allowance_closed"}) do
    Postgrex.query!(
      connection,
      "update episode_focus_allow_windows set ended_at=now() where tenant_id=$1 and space_id=$2 and episode_id=$3 and ended_at is null and ends_at > now()",
      Scope.episode(identity.episode)
    )

    :ok
  end

  defp update_command_product(_connection, _identity, _event), do: :ok

  defp product_update!(connection, sql, params) do
    case Postgrex.query!(connection, sql, params).rows do
      [[_id]] -> :ok
      [] -> Postgrex.rollback(connection, {:error, :invalid_state})
    end
  end

  def receipt_bytes(command, outcome, reason, event_id, revision, digest \\ nil) do
    CanonicalJSON.encode!(%{
      "command_id" => command.id,
      "command_name" => Atom.to_string(command.name),
      "outcome" => Atom.to_string(outcome),
      "rejection_reason" => reason && Atom.to_string(reason),
      "event_id" => event_id,
      "resulting_revision" => revision,
      "resulting_state_digest" => digest && Base.encode16(digest, case: :lower),
      "request_fingerprint" => Base.url_encode64(command.fingerprint, padding: false)
    })
    |> byte_size()
  end

  def receipt_command_name(command), do: Atom.to_string(command.name)
end
