defmodule ChalkSync.StuckDatabase do
  @moduledoc """
  A table nobody can read, and connections that give up on it the slow way. When a query times out, Postgrex asks
  Postgres to cancel it and closes the connection. If the cancel is answered first, the query fails; if the close is
  seen first, DBConnection runs the query again on a new connection. `ChalkSync.DatabaseProxy` drops the cancel, so
  the close always wins and every retry the caller allows does happen.
  """

  alias ChalkSync.DatabaseProxy
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess

  @doc "Runs `work` while `table` is locked, and returns how many milliseconds it took with its result."
  @spec held(String.t(), (-> result)) :: {non_neg_integer(), result} when result: term()
  def held(table, work) do
    {proxy, url} = DatabaseProxy.start()
    connections = SyncPostgres.start_connections(url, 2)
    previous = Application.get_env(:chalk_sync, :database_connections)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))
    unlock = lock_table(table)

    try do
      started = System.monotonic_time(:millisecond)
      result = work.()
      {System.monotonic_time(:millisecond) - started, result}
    after
      unlock.()
      SyncPostgres.restore_env(:database_connections, previous)
      Enum.each(connections, &TestProcess.stop/1)
      DatabaseProxy.stop(proxy)
    end
  end

  @doc "Locks `table` from a connection of its own, and returns the function that lets it go."
  @spec lock_table(String.t()) :: (-> :ok)
  def lock_table(table) do
    [connection] = SyncPostgres.start_connections(SyncPostgres.database_url!(), 1)
    parent = self()

    lock =
      Task.async(fn ->
        Postgrex.transaction(
          connection,
          fn transaction ->
            # Postgres ends a session that idles in a transaction for a minute; this lock may be held for longer.
            Postgrex.query!(transaction, "set local idle_in_transaction_session_timeout = 0", [])
            Postgrex.query!(transaction, "lock table #{table} in access exclusive mode", [])
            send(parent, {:locked, self()})
            receive do: (:release -> :ok)
          end,
          timeout: :infinity
        )
      end)

    pid = lock.pid
    receive do: ({:locked, ^pid} -> :ok), after: (5_000 -> raise("#{table} was not locked"))

    fn ->
      send(pid, :release)
      {:ok, :ok} = Task.await(lock)
      TestProcess.stop(connection)
    end
  end
end
