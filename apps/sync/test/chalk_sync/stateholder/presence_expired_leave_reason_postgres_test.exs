defmodule ChalkSync.PresenceExpiredLeaveReasonPostgresTest do
  # An Android phone that sat in the background past its presence lease was removed by the API's presence sweep,
  # and its seat recorded last_left_reason = 'left', the same as someone who pressed Leave.
  use ExUnit.Case, async: false

  alias ChalkSync.Stateholder.Postgres.ExternalOperationFinalizer.Facts
  alias ChalkSync.Stateholder.Postgres.Scope
  alias ChalkSync.Stateholder.Postgres.SQL.ExternalOperationFinalizer, as: SQL
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.UUID

  @database_url System.get_env("CHALK_SYNC_TEST_DATABASE_URL") ||
                  System.get_env("CHALK_DATABASE_URL")

  if is_nil(@database_url), do: @moduletag(skip: "set CHALK_SYNC_TEST_DATABASE_URL")

  setup_all do
    connections = SyncPostgres.start_connections(@database_url)
    on_exit(fn -> Enum.each(connections, &TestProcess.stop/1) end)
    {:ok, connection: hd(connections)}
  end

  setup %{connection: connection} do
    seed = SyncPostgres.seed_episode(connection, 2)
    on_exit(fn -> SyncPostgres.cleanup(connection, seed.episode) end)
    {:ok, seed: seed}
  end

  for {request_key, reason} <- [
        {"presence_expired_", "presence_expired"},
        {"client-leave-", "left"}
      ] do
    test "a leave filed under #{request_key} records #{reason}", %{
      connection: connection,
      seed: seed
    } do
      [_owner, identity] = seed.identities

      assert leave_reason(connection, identity, unquote(request_key) <> UUID.generate()) ==
               unquote(reason)
    end
  end

  defp leave_reason(connection, identity, request_key) do
    operation_id = UUID.generate()
    episode = identity.episode

    {:ok, reason} =
      Postgrex.transaction(connection, fn transaction ->
        Postgrex.query!(transaction, "select set_config('chalk.entry_writer','1',true)", [])

        Postgrex.query!(
          transaction,
          "update participants set status = 'leaving' where tenant_id = $1 and space_id = $2 and episode_id = $3 and id = $4",
          Scope.episode(episode) ++ [Scope.uuid(identity.participant_id)]
        )

        Postgrex.query!(
          transaction,
          """
          insert into sync_external_operations (tenant_id, space_id, episode_id, external_operation_id, request_key,
            request_fingerprint, operation_name, target_participant_id, target_participant_generation, payload)
          values ($1, $2, $3, $4, $5, $6, 'participant_leave', $7, $8, '{}')
          """,
          Scope.episode(episode) ++
            [Scope.uuid(operation_id), request_key, :crypto.hash(:sha256, request_key)] ++
            [Scope.uuid(identity.participant_id), identity.participant_generation]
        )

        Postgrex.query!(
          transaction,
          SQL.complete_external_participant(),
          Scope.episode(episode) ++
            [
              Scope.uuid(identity.participant_id),
              identity.participant_generation,
              false,
              nil,
              Scope.uuid(operation_id)
            ] ++
            [Facts.leave_reason(%{request_key: request_key})]
        )

        %{rows: [[reason]]} =
          Postgrex.query!(
            transaction,
            "select last_left_reason from participants where id = $1",
            [Scope.uuid(identity.participant_id)]
          )

        Postgrex.rollback(transaction, reason)
      end)
      |> case do
        {:error, reason} -> {:ok, reason}
        other -> other
      end

    reason
  end
end
