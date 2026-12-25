defmodule ChalkSync.DatabaseProxy do
  @moduledoc """
  A TCP proxy in front of the test database. It drops cancel requests, and calls `on_trip` each time a client sends
  something after the database last answered, which is one trip however the bytes were split.
  """

  alias ChalkSync.SyncPostgres

  @cancel_request <<16::32, 1234::16, 5678::16>>

  @doc "Starts the proxy, and returns it with the database URL that goes through it."
  @spec start((-> term())) :: {pid(), String.t()}
  def start(on_trip \\ fn -> :ok end) do
    uri = URI.parse(SyncPostgres.database_url!())
    upstream = {String.to_charlist(uri.host), uri.port || 5432}
    options = [:binary, active: false, reuseaddr: true, ip: {127, 0, 0, 1}]
    {:ok, listener} = :gen_tcp.listen(0, options)
    {:ok, port} = :inet.port(listener)
    pid = spawn_link(fn -> accept(listener, upstream, on_trip) end)
    :ok = :gen_tcp.controlling_process(listener, pid)
    {pid, URI.to_string(%{uri | host: "127.0.0.1", port: port})}
  end

  @spec stop(pid()) :: true
  def stop(proxy) do
    Process.unlink(proxy)
    Process.exit(proxy, :kill)
  end

  defp accept(listener, upstream, on_trip) do
    {:ok, client} = :gen_tcp.accept(listener)

    case :gen_tcp.recv(client, 0, 5_000) do
      {:ok, @cancel_request <> _key} -> :gen_tcp.close(client)
      {:ok, first} -> forward(client, first, upstream, on_trip)
      {:error, _reason} -> :gen_tcp.close(client)
    end

    accept(listener, upstream, on_trip)
  end

  defp forward(client, first, {host, port}, on_trip) do
    {:ok, server} = :gen_tcp.connect(host, port, [:binary, active: false, nodelay: true], 5_000)
    :ok = :gen_tcp.send(server, first)
    answered = :atomics.new(1, [])
    spawn_link(fn -> relay(client, server, fn -> trip(answered, on_trip) end) end)
    spawn_link(fn -> relay(server, client, fn -> :atomics.put(answered, 1, 1) end) end)
  end

  defp trip(answered, on_trip) do
    if :atomics.exchange(answered, 1, 0) == 1, do: on_trip.()
  end

  defp relay(from, to, on_data) do
    case :gen_tcp.recv(from, 0) do
      {:ok, data} ->
        on_data.()
        :gen_tcp.send(to, data)
        relay(from, to, on_data)

      {:error, _reason} ->
        :gen_tcp.shutdown(to, :write)
    end
  end
end
