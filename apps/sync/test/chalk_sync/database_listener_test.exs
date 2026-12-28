defmodule ChalkSync.DatabaseListenerTest do
  @moduledoc """
  A LISTEN connection that hears nothing must still notice that its network path died. Postgrex pings
  after 5 s without a message and gives the answer 15 s, so a dead path is replaced in about 20 s.
  """
  use ExUnit.Case, async: false

  alias ChalkSync.Database
  alias ChalkSync.Database.Channels
  alias ChalkSync.Database.Listener
  alias ChalkSync.ScreenAnnotation.Fanout, as: Annotation
  alias ChalkSync.ScreenAnnotation.Presence
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.SyncPostgres
  alias ChalkSync.UUID

  @moduletag timeout: 90_000
  @idle_interval_ms 5_000

  setup do
    [connection] = SyncPostgres.start_connections(SyncPostgres.database_url!(), 1)
    {:ok, connection: connection, proxy: start_proxy()}
  end

  test "one connection hears everything, and is pinged when it reconnects and then hears nothing",
       ctx do
    start_supervised!(SyncPostgres.listener())
    first = await_listener(ctx.connection)
    [{_pid, {_changed_at, query}}] = Map.to_list(first)
    assert for(channel <- Channels.all(), not (query =~ channel), do: channel) == []
    terminate(ctx.connection, first)
    second = await_listener(ctx.connection, first)

    Process.sleep(2 * @idle_interval_ms)
    now = listeners(ctx.connection)
    assert Map.keys(now) == Map.keys(second)
    [{pid, {changed_at, _query}}] = Map.to_list(second)
    refute match?({^changed_at, _}, now[pid])
  end

  test "a listener whose path goes silent is replaced and wakes its sockets", ctx do
    start_supervised!(SyncPostgres.listener(ctx.proxy.url))
    start_supervised!({Annotation, source_id: UUID.generate(), publisher: ctx.connection})
    first = await_listener(ctx.connection)
    terminate(ctx.connection, first)
    second = await_listener(ctx.connection, first)

    episode = %EpisodeKey{
      tenant_id: UUID.generate(),
      space_id: UUID.generate(),
      episode_id: UUID.generate()
    }

    identity = %{episode: episode, participant_id: UUID.generate()}
    Presence.begin_refresh(identity)
    refute_receive :annotation_changed, 100

    silenced_at = System.monotonic_time(:millisecond)
    silence(ctx.proxy)
    # The first wake-up reports the loss, the second that LISTEN is back.
    assert_receive :annotation_changed, 25_000
    Presence.begin_refresh(identity)
    assert_receive :annotation_changed, 5_000
    assert (System.monotonic_time(:millisecond) - silenced_at) in 15_000..25_000
    await_listener(ctx.connection, Map.merge(first, second))

    Presence.begin_refresh(identity)
    payload = "#{episode.tenant_id}:#{episode.space_id}:#{episode.episode_id}:control"
    notify(ctx.connection, "chalk_screen_annotation", payload)
    assert_receive :annotation_changed, 1_000
  end

  # A ping that falls due while the connection is down must not reach the missing connection.
  test "the listener outlives an outage longer than the idle interval", ctx do
    owner = start_supervised!(SyncPostgres.listener(ctx.proxy.url))
    first = await_listener(ctx.connection)
    reference = Process.monitor(owner)

    refuse(ctx.proxy, true)
    terminate(ctx.connection, first)
    Process.sleep(@idle_interval_ms + 1_000)
    refuse(ctx.proxy, false)

    await_listener(ctx.connection, first)
    refute_received({:DOWN, ^reference, _, _, _})
  end

  test "a subscriber hears each state, also when it comes late or the listener crashes", ctx do
    [channel | _] = Channels.all()
    :ok = Listener.subscribe([channel])
    listener = start_supervised!(SyncPostgres.listener())
    assert_receive {Listener, :offline}
    assert_receive {Listener, :ready}, 5_000

    late =
      Task.async(fn -> Listener.subscribe([]) && receive(do: ({Listener, status} -> status)) end)

    assert Task.await(late) == :ready

    Process.exit(listener, :kill)
    assert_receive {Listener, :offline}, 5_000
    assert_receive {Listener, :ready}, 5_000
    notify(ctx.connection, channel, "after the crash")
    assert_receive {Listener, ^channel, "after the crash"}, 1_000
  end

  # A ping reads from the same connection that notifications arrive on.
  test "a notification that arrives during a ping is heard", ctx do
    {:ok, options} = Database.listener_options(SyncPostgres.database_url!())
    listener = start_supervised!({Postgrex.Notifications, options ++ [idle_interval: 1]})
    Postgrex.Notifications.listen!(listener, "ping_loss")

    sent = Enum.map(1..600, &Integer.to_string/1)

    for payload <- sent do
      notify(ctx.connection, "ping_loss", payload)
      Process.sleep(rem(String.to_integer(payload), 4))
    end

    heard =
      for payload <- sent do
        receive do
          {:notification, ^listener, _, "ping_loss", ^payload} -> payload
        after
          200 -> nil
        end
      end

    assert sent -- heard == []
  end

  defp notify(connection, channel, payload),
    do: Postgrex.query!(connection, "select pg_notify($1, $2)", [channel, payload])

  defp terminate(connection, listeners) do
    for pid <- Map.keys(listeners),
        do: Postgrex.query!(connection, "select pg_terminate_backend($1)", [pid])
  end

  defp await_listener(connection, gone \\ %{}) do
    Enum.find_value(1..200, fn _ ->
      found = Map.drop(listeners(connection), Map.keys(gone))
      if map_size(found) == 1, do: found, else: Process.sleep(50) && nil
    end) || flunk("expected one listener, found #{inspect(listeners(connection))}")
  end

  defp listeners(connection) do
    %{rows: rows} =
      Postgrex.query!(
        connection,
        """
        select pid, state_change, query from pg_stat_activity
        where state = 'idle' and query ilike '%listen %' and pid <> pg_backend_pid()
        """,
        []
      )

    Map.new(rows, fn [pid, changed_at, query] -> {pid, {changed_at, query}} end)
  end

  # A TCP forwarder between a listener and Postgres. `silence` makes it swallow all that the open
  # connections send, without closing them; later connections work. `refuse` closes new ones at once.
  defp start_proxy do
    uri = URI.parse(SyncPostgres.database_url!())
    upstream = {String.to_charlist(uri.host), uri.port || 5432}
    switches = :atomics.new(2, [])
    parent = self()

    pid =
      spawn(fn ->
        options = [:binary, active: false, reuseaddr: true, ip: {127, 0, 0, 1}]
        {:ok, listener} = :gen_tcp.listen(0, options)
        {:ok, port} = :inet.port(listener)
        send(parent, {:proxy_port, port})
        accept(listener, upstream, switches)
      end)

    on_exit(fn -> Process.exit(pid, :kill) end)
    assert_receive {:proxy_port, port}, 5_000
    %{url: URI.to_string(%{uri | host: "127.0.0.1", port: port}), switches: switches}
  end

  defp silence(%{switches: switches}), do: :atomics.add(switches, 1, 1)
  defp refuse(%{switches: switches}, on?), do: :atomics.put(switches, 2, if(on?, do: 1, else: 0))

  defp accept(listener, upstream, switches) do
    {:ok, client} = :gen_tcp.accept(listener)

    if :atomics.get(switches, 2) == 1,
      do: :gen_tcp.close(client),
      else: forward(client, upstream, switches)

    accept(listener, upstream, switches)
  end

  defp forward(client, {host, port}, switches) do
    {:ok, server} = :gen_tcp.connect(host, port, [:binary, active: false], 5_000)
    generation = :atomics.get(switches, 1)
    open? = fn -> :atomics.get(switches, 1) == generation end

    spawn_link(fn -> relay(client, server, open?) end)
    spawn_link(fn -> relay(server, client, open?) end)
  end

  defp relay(from, to, open?) do
    case :gen_tcp.recv(from, 0) do
      {:ok, data} ->
        if open?.(), do: :gen_tcp.send(to, data)
        relay(from, to, open?)

      {:error, _reason} ->
        if open?.(), do: :gen_tcp.shutdown(to, :write)
    end
  end
end
