defmodule ChalkSync.DatabaseIsolationTest do
  # Polls, retention sweeps and readiness probes run beside the live Episode shards, never on them: on a
  # single-connection shard they would queue ahead of a call's transactions, or time out and disconnect it.
  use ExUnit.Case, async: false

  alias ChalkSync.Database
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.UUID

  @pool_size 2
  @purposes [:background, :retention, :readiness]

  setup do
    saved =
      Map.new([:database_connections, :database_pool_size], fn key ->
        {key, Application.fetch_env(:chalk_sync, key)}
      end)

    Application.delete_env(:chalk_sync, :database_connections)
    Application.put_env(:chalk_sync, :database_pool_size, @pool_size)

    on_exit(fn ->
      for {key, value} <- saved do
        case value do
          {:ok, previous} -> Application.put_env(:chalk_sync, key, previous)
          :error -> Application.delete_env(:chalk_sync, key)
        end
      end
    end)

    url = ChalkSync.SyncPostgres.database_url!()
    start_supervised!({Database, url: url, pool_size: @pool_size})
    {:ok, options} = Database.connection_options(url)
    observer = start_supervised!({Postgrex, options}, id: :observer)

    %{episode: episode(), observer: observer}
  end

  test "work that belongs to no Episode has connections of its own", %{episode: episode} do
    shards =
      for offset <- 0..(@pool_size - 1),
          do: GenServer.whereis(Database.connection(episode, offset))

    purposes = for purpose <- @purposes, do: GenServer.whereis(Database.connection_for(purpose))

    assert Enum.all?(shards ++ purposes, &is_pid/1)
    assert length(Enum.uniq(shards ++ purposes)) == @pool_size + length(@purposes)
  end

  test "a long retention statement holds up no Episode shard", %{
    episode: episode,
    observer: observer
  } do
    sweep =
      Task.async(fn ->
        Postgrex.query!(Database.connection_for(:retention), "select pg_sleep(1.5)", [],
          timeout: 5_000
        )
      end)

    # The sweep has reached Postgres once its backend reports the sleep.
    await_sleeping(observer)

    for offset <- 0..(@pool_size - 1) do
      {elapsed_us, result} =
        :timer.tc(fn -> Postgrex.query(Database.connection(episode, offset), "select 1", []) end)

      assert {:ok, %{rows: [[1]]}} = result
      assert elapsed_us < 500_000
    end

    Task.await(sweep, 5_000)
  end

  defp await_sleeping(observer, attempts \\ 50) do
    %{rows: [[sleeping]]} =
      Postgrex.query!(
        observer,
        "select count(*) from pg_stat_activity where datname = current_database() and query = 'select pg_sleep(1.5)' and state = 'active'",
        []
      )

    cond do
      sleeping > 0 ->
        :ok

      attempts == 0 ->
        flunk("the retention sweep never started")

      true ->
        Process.sleep(20)
        await_sleeping(observer, attempts - 1)
    end
  end

  defp episode,
    do: %EpisodeKey{
      tenant_id: UUID.generate(),
      space_id: UUID.generate(),
      episode_id: UUID.generate()
    }
end
