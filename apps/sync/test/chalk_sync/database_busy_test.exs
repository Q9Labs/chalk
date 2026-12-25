defmodule ChalkSync.DatabaseBusyTest do
  # A class shares one connection, so on a busy machine its people wait for each other. Waiting a second or two
  # ends in an answer. Being sent away ends in a new socket, whose hello asks for more work than it saved.
  use ExUnit.Case, async: false

  alias ChalkSync.Database
  alias ChalkSync.Database.Patience
  alias ChalkSync.Episodes.Coordinator
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.Stateholder.Identity
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.SyncPostgres
  alias ChalkSync.UUID
  alias ChalkSync.WhiteboardV1.PostgresRepository.Store

  @nowhere "postgres://a:b@127.0.0.1:1/none?sslmode=disable"

  describe "while a class keeps its one connection busy" do
    setup do
      previous = Application.fetch_env(:chalk_sync, :database_connections)
      Application.delete_env(:chalk_sync, :database_connections)
      Application.put_env(:chalk_sync, :database_pool_size, 1)

      on_exit(fn ->
        Application.delete_env(:chalk_sync, :database_pool_size)
        with {:ok, value} <- previous, do: SyncPostgres.restore_env(:database_connections, value)
      end)

      start_supervised!({Database, url: SyncPostgres.database_url!(), pool_size: 1})
      :ok
    end

    test "everybody who asks patiently gets an answer" do
      # Eight people would wait 1.4 s each time, so many are turned away at first.
      answers = ask(8, 2, &Patience.run(&1, Patience.until()))
      assert Enum.all?(answers, &match?({:ok, _result}, &1))
    end

    test "too many people do not cost the class its connection" do
      # Twelve would wait 2.2 s, and a read may take two. A read that runs out of time closes the connection, and
      # everybody waits for a new one. So the queue turns people away before that.
      refusals =
        for {:error, reason} <- ask(12, 5, & &1.()),
            uniq: true,
            do: if(is_atom(reason), do: reason, else: reason.__struct__)

      assert refusals == [:dependency_unavailable]
    end
  end

  test "a database that never comes back is an answer within eight seconds" do
    previous = Application.fetch_env(:chalk_sync, :database_connections)
    Application.delete_env(:chalk_sync, :database_connections)
    Application.put_env(:chalk_sync, :database_pool_size, 1)

    on_exit(fn ->
      Application.delete_env(:chalk_sync, :database_pool_size)
      with {:ok, value} <- previous, do: SyncPostgres.restore_env(:database_connections, value)
    end)

    start_supervised!({Database, url: @nowhere, pool_size: 1})
    identity = identity()

    asked =
      Task.async(fn ->
        Patience.run(fn -> Postgres.admit_entry(identity, 1) end, Patience.until())
      end)

    assert Task.await(asked, 8_000) == {:retryable, :dependency_unavailable}
  end

  describe "while the database answers nobody" do
    setup do
      previous = Application.get_env(:chalk_sync, :database_connections)

      {:ok, options} =
        Database.connection_options(@nowhere)

      away = start_supervised!({Postgrex, options ++ [queue_target: 20, queue_interval: 20]})
      Application.put_env(:chalk_sync, :database_connections, fn _episode, _offset -> away end)
      on_exit(fn -> SyncPostgres.restore_env(:database_connections, previous) end)
    end

    test "a hello is told to come back" do
      assert Postgres.admit_entry(identity(), 1) == {:retryable, :dependency_unavailable}
    end

    test "a drawing is told to come back" do
      assert Store.transaction(identity(), fn _connection -> {:ok, :drawn} end) ==
               {:retryable, :storage_unavailable}
    end
  end

  test "a socket waits for a class that reads from the database for longer than three seconds" do
    identity = identity()
    socket = self()
    head = %{revision: 0, state_schema_version: 1, digest: <<0::256>>}
    {:ok, coordinator} = Coordinator.subscribe(identity, head, socket)
    digest = String.duplicate("0", 64)
    :sys.suspend(coordinator)

    waiting =
      for question <- [
            fn -> Coordinator.pop(coordinator, socket) end,
            fn -> Coordinator.acknowledge(coordinator, 1, digest, socket) end,
            fn -> Coordinator.advance_recovery(coordinator, socket) end,
            fn -> Coordinator.begin_recovery(identity, self(), %{}) end
          ],
          do: Task.async(question)

    Process.sleep(3_300)
    :sys.resume(coordinator)

    for answer <- Task.await_many(waiting),
        do: refute(answer == {:error, :coordinator_unavailable})
  end

  # Everybody asks a few times for 200 ms of the connection's time.
  defp ask(people, times, patiently) do
    connection = Database.connection(identity().episode)

    question = fn ->
      case Postgrex.query(connection, "select pg_sleep(0.2)", [], timeout: 2_000) do
        {:error, %DBConnection.ConnectionError{reason: :queue_timeout}} ->
          {:error, :dependency_unavailable}

        answer ->
          answer
      end
    end

    1..people
    |> Enum.map(fn _person -> Task.async(fn -> ask_again(times, patiently, question) end) end)
    |> Task.await_many(30_000)
    |> List.flatten()
  end

  defp ask_again(times, patiently, question),
    do: Enum.map(1..times, fn _time -> patiently.(question) end)

  defp identity do
    %Identity{
      episode: %EpisodeKey{
        tenant_id: UUID.generate(),
        space_id: UUID.generate(),
        episode_id: UUID.generate()
      },
      participant_id: UUID.generate(),
      participant_generation: 1
    }
  end
end
