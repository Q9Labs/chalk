defmodule ChalkSync.WorkWakeTest do
  # A committed pending, due row wakes the consumers within 50 ms; a claim or a retry pushed into the
  # future wakes nobody; a changed switch wakes its cache; and every (re)established LISTEN wakes everyone
  # to catch up.
  use ExUnit.Case, async: false

  alias ChalkSync.Database.WorkWake
  alias ChalkSync.ExternalOperationConsumer
  alias ChalkSync.LifecycleConsumer
  alias ChalkSync.Presenting
  alias ChalkSync.ScreenAnnotation
  alias ChalkSync.Stateholder.Operation
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.UUID

  @database_url System.get_env("CHALK_SYNC_TEST_DATABASE_URL") ||
                  System.get_env("CHALK_DATABASE_URL")
  if is_nil(@database_url), do: @moduletag(skip: "set CHALK_SYNC_TEST_DATABASE_URL")

  setup_all do
    previous = Application.get_env(:chalk_sync, :database_connections)
    connections = SyncPostgres.start_connections(@database_url, 2)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))

    on_exit(fn ->
      SyncPostgres.restore_env(:database_connections, previous)
      Enum.each(connections, &TestProcess.stop/1)
    end)

    {:ok, connection: hd(connections)}
  end

  setup %{connection: connection} do
    test = self()

    for {tag, name} <- [
          lifecycle: LifecycleConsumer,
          external: ExternalOperationConsumer.Local,
          annotation: ScreenAnnotation.Availability,
          presenting: Presenting.Availability
        ] do
      forwarder = spawn_link(fn -> forward(tag, test) end)
      Process.register(forwarder, name)
    end

    start_supervised!({WorkWake, name: :work_wake_test})
    start_supervised!(SyncPostgres.listener(@database_url))
    # LISTEN is established: every consumer and switch reads once to catch up.
    assert_receive {:wake, :lifecycle, _at}, 5_000

    for tag <- [:external, :annotation, :presenting],
        do: assert_receive({:wake, ^tag, _at}, 1_000)

    fixture = SyncPostgres.seed_episode(connection, 2, %{}, %{participants: [%{}, %{}]})
    on_exit(fn -> SyncPostgres.cleanup(connection, fixture.episode) end)
    flush_wakes()
    {:ok, fixture: fixture}
  end

  test "a notification wakes only the consumers of its table, within 50 ms", %{
    connection: connection
  } do
    sent_at = now_ms()

    Postgrex.query!(
      connection,
      "select pg_notify('chalk_sync_work', 'sync_lifecycle_intents')",
      []
    )

    assert_receive {:wake, :lifecycle, woken_at}, 1_000
    assert woken_at - sent_at < 50
    refute_receive {:wake, :external, _at}, 100
  end

  test "an operation that becomes due wakes the lanes; a claim and a later retry do not", %{
    connection: connection,
    fixture: %{episode: episode}
  } do
    {:ok, operation} = due_maximum_duration(connection, episode)

    assert {:ok, %{external_operation_id: operation_id}} =
             Postgres.begin_internal_operation(episode, operation)

    flush_wakes()

    set_next_attempt(connection, operation_id, "now() + interval '1 minute'")
    refute_receive {:wake, :external, _at}, 100

    set_next_attempt(connection, operation_id, "now()")
    assert_receive {:wake, :external, _at}, 1_000

    # The claim pushes next_attempt_at out by the lease, so it notifies no one.
    {:ok, claimed} = Postgres.claim_operations(64)
    assert operation_id in Enum.map(claimed, fn {_episode, op} -> op.external_operation_id end)
    refute_receive {:wake, :external, _at}, 100
  end

  test "a dropped LISTEN connection reconnects and wakes every consumer", %{
    connection: connection
  } do
    %{num_rows: 1} =
      Postgrex.query!(
        connection,
        """
        select pg_terminate_backend(pid) from pg_stat_activity
        where query like '%LISTEN chalk_sync_work%' and pid <> pg_backend_pid()
        """,
        []
      )

    assert_receive {:wake, :lifecycle, _at}, 10_000

    for tag <- [:external, :annotation, :presenting],
        do: assert_receive({:wake, ^tag, _at}, 1_000)
  end

  test "setting, changing or clearing a switch wakes only that switch", %{connection: connection} do
    for {table, column, tag, other} <- [
          {"screen_annotation_settings", "enabled", :annotation, :presenting},
          {"presenting_settings", "enabled", :presenting, :annotation},
          {"presenting_api_capability", "servable", :presenting, :annotation}
        ],
        statement <- [
          "insert into #{table} (singleton, #{column}) values (true, true) on conflict (singleton) do nothing",
          "update #{table} set #{column} = false where singleton",
          "delete from #{table} where singleton"
        ] do
      Postgrex.query!(connection, statement, [])
      assert_receive {:wake, ^tag, _at}, 1_000
      refute_receive {:wake, ^other, _at}, 50
    end
  end

  defp forward(tag, test) do
    receive do
      :wake -> send(test, {:wake, tag, now_ms()})
    end

    forward(tag, test)
  end

  defp flush_wakes do
    receive do
      {:wake, _tag, _at} -> flush_wakes()
    after
      50 -> :ok
    end
  end

  defp due_maximum_duration(connection, episode) do
    %{rows: [[generation]]} =
      Postgrex.query!(
        connection,
        """
        update episodes
        set deadline_at = now() - interval '1 second', deadline_generation = deadline_generation + 1
        where id = $1
        returning deadline_generation
        """,
        [UUID.dump!(episode.episode_id)]
      )

    Operation.new("work_wake_max_duration_1", :maximum_duration_expired, %{
      "deadlineGeneration" => generation
    })
  end

  defp set_next_attempt(connection, operation_id, at) do
    Postgrex.query!(
      connection,
      "update sync_external_operations set next_attempt_at = #{at} where external_operation_id = $1",
      [UUID.dump!(operation_id)]
    )
  end

  defp now_ms, do: System.monotonic_time(:millisecond)
end
