defmodule ChalkSync.Presenting.AvailabilityTest do
  use ChalkSync.WhiteboardV1.PostgresRepositoryCase, async: false

  alias ChalkSync.Database.WorkWake
  alias ChalkSync.Presenting.Availability
  alias ChalkSync.Presenting.Fanout
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.UUID

  setup %{connection: db} do
    clear(db)
    on_exit(fn -> clear(db) end)
    start_availability(true)
    start_supervised!(ChalkSync.SyncPostgres.listener())
    start_supervised!({WorkWake, []})
    :ok
  end

  test "offers presenting under the node default until the API has published", %{connection: db} do
    assert Application.get_env(:chalk_sync, :presenting_default)
    wait_for(true)

    publish_servable(db, false)
    wait_for(false)

    clear(db)
    wait_for(true)
  end

  test "never offers presenting while the API cannot serve it, even with the override on", %{
    connection: db
  } do
    publish_servable(db, false)
    set_override(db, true)
    wait_for(false)

    publish_servable(db, true)
    wait_for(true)
  end

  test "the operator override still turns a servable presenting off", %{connection: db} do
    publish_servable(db, true)
    set_override(db, false)
    wait_for(false)

    set_override(db, true)
    wait_for(true)
  end

  test "once the API has published, it decides even when the node default is off", %{
    connection: db
  } do
    stop_supervised!(Availability)
    start_availability(false)
    wait_for(false)

    publish_servable(db, true)
    wait_for(true)

    set_override(db, false)
    wait_for(false)
  end

  # Sockets poll slowly, so a flip of the switch must reach them at once.
  test "a change of the switch wakes every presenting socket", %{connection: db} do
    wait_for(true)

    key = %EpisodeKey{
      tenant_id: UUID.generate(),
      space_id: UUID.generate(),
      episode_id: UUID.generate()
    }

    Fanout.join(key)
    on_exit(fn -> Fanout.leave(key) end)
    flush_changed()

    publish_servable(db, false)
    assert_receive :presenting_changed, 3_000
    wait_for(false)

    publish_servable(db, true)
    assert_receive :presenting_changed, 3_000
  end

  test "an unchanged switch leaves sockets alone" do
    wait_for(true)

    key = %EpisodeKey{
      tenant_id: UUID.generate(),
      space_id: UUID.generate(),
      episode_id: UUID.generate()
    }

    Fanout.join(key)
    on_exit(fn -> Fanout.leave(key) end)
    flush_changed()

    for _read <- 1..3, do: send(Availability, :wake)
    refute_receive :presenting_changed, 500
  end

  # A poll used to give up after 250 ms on the client, which disconnects the connection it borrowed: on an Episode
  # shard that dropped live calls. Postgres now cancels a slow read and the switch keeps its last answer.
  test "a stuck read is cancelled in Postgres, keeps its connection and does not flip the switch" do
    wait_for(true)
    backend = backend_pid()

    {:ok, options} = ChalkSync.Database.connection_options(ChalkSync.SyncPostgres.database_url!())
    locker = start_supervised!({Postgrex, options}, id: :locker)
    parent = self()

    holder =
      Task.async(fn ->
        Postgrex.transaction(locker, fn transaction ->
          Postgrex.query!(
            transaction,
            "lock table presenting_settings in access exclusive mode",
            []
          )

          send(parent, :locked)
          Process.sleep(2_000)
        end)
      end)

    # The read this starts, and its retry, meet the lock.
    assert_receive :locked, 2_000
    send(Availability, :wake)
    Process.sleep(1_700)
    assert Availability.enabled?()

    Task.await(holder, 5_000)
    assert backend_pid() == backend
    wait_for(true)
  end

  defp backend_pid do
    %{rows: [[pid]]} =
      Postgrex.query!(
        ChalkSync.Database.connection_for(:background),
        "select pg_backend_pid()",
        []
      )

    pid
  end

  defp flush_changed do
    receive do
      :presenting_changed -> flush_changed()
    after
      0 -> :ok
    end
  end

  defp start_availability(default) do
    previous = Application.get_env(:chalk_sync, :presenting_default)
    Application.put_env(:chalk_sync, :presenting_default, default)
    on_exit(fn -> Application.put_env(:chalk_sync, :presenting_default, previous) end)
    start_supervised!(Availability)
  end

  defp publish_servable(db, servable) do
    Postgrex.query!(
      db,
      "insert into presenting_api_capability (singleton, servable) values (true, $1) on conflict (singleton) do update set servable = excluded.servable",
      [servable]
    )
  end

  defp set_override(db, enabled) do
    Postgrex.query!(
      db,
      "insert into presenting_settings (singleton, enabled) values (true, $1) on conflict (singleton) do update set enabled = excluded.enabled",
      [enabled]
    )
  end

  defp clear(db) do
    Postgrex.query!(db, "delete from presenting_api_capability", [])
    Postgrex.query!(db, "delete from presenting_settings", [])
  end

  defp wait_for(expected, attempts \\ 40) do
    cond do
      Availability.enabled?() == expected ->
        :ok

      attempts == 0 ->
        flunk("Availability.enabled?() never became #{expected}")

      true ->
        Process.sleep(100)
        wait_for(expected, attempts - 1)
    end
  end
end
