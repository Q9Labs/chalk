defmodule ChalkSync.Stateholder.CommandCommitPostgresTest do
  @moduledoc """
  A committed command saves its event, control row, receipt and head notification in one statement: all of them, or
  none.
  """
  use ExUnit.Case, async: false

  alias ChalkSync.Database
  alias ChalkSync.DatabaseProxy
  alias ChalkSync.Episodes.Reducer
  alias ChalkSync.Stateholder.Command
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.Stateholder.Postgres.CommandPersistence
  alias ChalkSync.Stateholder.Postgres.SQL.Control, as: ControlSQL
  alias ChalkSync.Stateholder.Postgres.Transaction
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.UUID

  setup_all do
    previous = Application.get_env(:chalk_sync, :database_connections)
    connections = SyncPostgres.start_connections(SyncPostgres.database_url!(), 2)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))

    on_exit(fn ->
      SyncPostgres.restore_env(:database_connections, previous)
      Enum.each(connections, &TestProcess.stop/1)
    end)

    {:ok, connection: hd(connections)}
  end

  setup %{connection: connection} do
    fixture = SyncPostgres.seed_episode(connection)
    on_exit(fn -> SyncPostgres.cleanup(connection, fixture.episode) end)
    {:ok, episode: fixture.episode, identity: hd(fixture.identities), state: fixture.state}
  end

  # Postgrex makes two trips for a statement it has not cached, and one each for begin and commit.
  test "a raised hand takes 14 trips to the database", %{identity: identity} do
    trips = :counters.new(1, [])
    {proxy, url} = DatabaseProxy.start(fn -> :counters.add(trips, 1, 1) end)
    connections = SyncPostgres.start_connections(url, 1)
    direct = Application.get_env(:chalk_sync, :database_connections)
    Application.put_env(:chalk_sync, :database_connections, connections)

    try do
      assert {:ok, %{result: :committed}} = Postgres.decide_command(identity, hand(true))
      :counters.put(trips, 1, 0)
      assert {:ok, %{result: :committed}} = Postgres.decide_command(identity, hand(false))
      assert :counters.get(trips, 1) == 14
    after
      Application.put_env(:chalk_sync, :database_connections, direct)
      Enum.each(connections, &TestProcess.stop/1)
      DatabaseProxy.stop(proxy)
    end
  end

  test "listeners hear one head, and only once the transaction commits", ctx do
    listen()
    %{episode: episode, identity: identity, state: state} = ctx

    assert {:error, :undone} =
             transaction(ctx.connection, fn transaction ->
               commit(transaction, identity, hand(true), state)
               Postgrex.rollback(transaction, :undone)
             end)

    {:ok, decision} =
      transaction(ctx.connection, fn transaction ->
        {decision, _state} = commit(transaction, identity, hand(true), state)
        refute_receive {:notification, _, _, _, _}, 200
        decision
      end)

    payload =
      "#{episode.tenant_id}:#{episode.space_id}:#{episode.episode_id}:#{decision.revision}"

    assert_receive {:notification, _, _, _, ^payload}, 2_000
    refute_receive {:notification, _, _, _, _}, 200
    assert saved(ctx.connection, episode) == {decision.revision, 1, 1}
  end

  test "a control row at another revision keeps every write out of the transaction", ctx do
    before = saved(ctx.connection, ctx.episode)
    ahead = %{ctx.state | revision: ctx.state.revision + 1}

    # Read inside the transaction, so this does not pass just because the caller rolls back.
    assert {:ok, {{:retryable, :overloaded}, ^before}} =
             transaction(ctx.connection, fn transaction ->
               {DBConnection, _reference, reason} =
                 catch_throw(commit(transaction, ctx.identity, hand(true), ahead))

               {reason, saved(transaction, ctx.episode)}
             end)
  end

  for full <- [
        "participant_event_count = 250000",
        "participant_event_bytes = 2147483648",
        "receipt_count = 500000",
        "receipt_bytes = 4294967296",
        "snapshot_reserved_bytes = 1048575, snapshot_bytes = 1"
      ] do
    test "a control row with #{full} saves nothing more", ctx do
      listen()

      Postgrex.query!(
        ctx.connection,
        "update sync_episode_control set #{unquote(full)} where episode_id = $1",
        [UUID.dump!(ctx.episode.episode_id)]
      )

      before = saved(ctx.connection, ctx.episode)

      assert {:retryable, :overloaded} = Postgres.decide_command(ctx.identity, hand(true))
      assert saved(ctx.connection, ctx.episode) == before
      refute_receive {:notification, _, _, _, _}, 200
    end
  end

  test "a repeated command gets its first answer again", %{identity: identity} = ctx do
    command = hand(true)
    assert {:ok, first} = Postgres.decide_command(identity, command)
    assert {:ok, again} = Postgres.decide_command(identity, command)

    assert %{result: :committed, delivery: :original} = first
    assert again == %{first | delivery: :duplicate, event: nil}
    assert saved(ctx.connection, ctx.episode) == {first.revision, 1, 1}
  end

  test "a second write of one command names the receipt it repeats", ctx do
    command = hand(true)

    error =
      assert_raise Postgrex.Error, fn ->
        transaction(ctx.connection, fn transaction ->
          {_decision, state} = commit(transaction, ctx.identity, command, ctx.state)
          commit(transaction, ctx.identity, %{command | payload: %{"raised" => false}}, state)
        end)
      end

    assert %{code: :unique_violation, constraint: "sync_command_receipts_pkey"} = error.postgres
  end

  test "a receipt is still checked against its event at commit", ctx do
    error =
      assert_raise Postgrex.Error, fn ->
        transaction(ctx.connection, fn transaction ->
          {decision, _state} = commit(transaction, ctx.identity, hand(true), ctx.state)

          Postgrex.query!(
            transaction,
            "update sync_control_events set command_id = $2 where event_id = $1",
            [UUID.dump!(decision.event_id), UUID.generate()]
          )

          # Runs the checks that wait for commit. A commit that fails would also cost the shared connection.
          Postgrex.query!(transaction, "set constraints all immediate", [])
        end)
      end

    assert error.postgres.message =~ "event origin does not match"
  end

  test "the entry rollout still refuses a writer without its setting", ctx do
    error =
      assert_raise Postgrex.Error, fn ->
        transaction(ctx.connection, fn transaction ->
          Postgrex.query!(transaction, "select set_config('chalk.entry_writer', '', true)", [])
          commit(transaction, ctx.identity, hand(true), ctx.state)
        end)
      end

    assert error.postgres.message == "Sync entry writer upgrade required"
  end

  # Opened the way a real command's transaction is.
  defp transaction(connection, work) do
    Postgrex.transaction(connection, fn transaction ->
      Transaction.configure(transaction)
      work.(transaction)
    end)
  end

  defp hand(raised) do
    {:ok, command} = Command.new(UUID.generate(), :set_hand_raised, %{"raised" => raised})
    command
  end

  defp commit(connection, identity, command, state) do
    {:change, event, next} =
      Reducer.decide_command(state, identity.participant_id, command.name, command.payload)

    {CommandPersistence.commit(connection, identity, command, event, next), next}
  end

  defp listen do
    {:ok, options} = Database.listener_options(SyncPostgres.database_url!())
    listener = start_supervised!({Postgrex.Notifications, options})
    Postgrex.Notifications.listen(listener, ControlSQL.head_channel())
  end

  # The control revision, and how many command events and receipts are stored.
  defp saved(connection, episode) do
    %{rows: [[revision, events, receipts]]} =
      Postgrex.query!(
        connection,
        """
        select control_revision,
          (select count(*) from sync_control_events where episode_id = $1 and command_id is not null),
          (select count(*) from sync_command_receipts where episode_id = $1)
        from sync_episode_control where episode_id = $1
        """,
        [UUID.dump!(episode.episode_id)]
      )

    {revision, events, receipts}
  end
end
