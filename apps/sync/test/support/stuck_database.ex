defmodule ChalkSync.StuckDatabase do
  @moduledoc """
  A table nobody can read, and connections that give up on it the slow way. When a query times out, Postgrex asks
  Postgres to cancel it and closes the connection. If the cancel is answered first, the query fails; if the close is
  seen first, DBConnection runs the query again on a new connection. The proxy here drops the cancel, so the close
  always wins and every retry the caller allows does happen.
  """

  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess

  @cancel_request <<16::32, 1234::16, 5678::16>>

  @doc "Runs `work` while `table` is locked, and returns how many milliseconds it took with its result."
  @spec held(String.t(), (-> result)) :: {non_neg_integer(), result} when result: term()
  def held(table, work) do
    {proxy, url} = start_proxy()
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
      Process.unlink(proxy)
      Process.exit(proxy, :kill)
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

  defp start_proxy do
    uri = URI.parse(SyncPostgres.database_url!())
    upstream = {String.to_charlist(uri.host), uri.port || 5432}
    options = [:binary, active: false, reuseaddr: true, ip: {127, 0, 0, 1}]
    {:ok, listener} = :gen_tcp.listen(0, options)
    {:ok, port} = :inet.port(listener)
    pid = spawn_link(fn -> accept(listener, upstream) end)
    :ok = :gen_tcp.controlling_process(listener, pid)
    {pid, URI.to_string(%{uri | host: "127.0.0.1", port: port})}
  end

  defp accept(listener, {host, port} = upstream) do
    {:ok, client} = :gen_tcp.accept(listener)

    case :gen_tcp.recv(client, 0, 5_000) do
      {:ok, @cancel_request <> _key} ->
        :gen_tcp.close(client)

      {:ok, first} ->
        {:ok, server} = :gen_tcp.connect(host, port, [:binary, active: false], 5_000)
        :ok = :gen_tcp.send(server, first)
        spawn_link(fn -> relay(client, server) end)
        spawn_link(fn -> relay(server, client) end)

      {:error, _reason} ->
        :gen_tcp.close(client)
    end

    accept(listener, upstream)
  end

  defp relay(from, to) do
    case :gen_tcp.recv(from, 0) do
      {:ok, data} ->
        :gen_tcp.send(to, data)
        relay(from, to)

      {:error, _reason} ->
        :gen_tcp.shutdown(to, :write)
    end
  end
end
