defmodule ChalkSync.DatabaseListenerTest do
  @moduledoc """
  A LISTEN connection that hears nothing must still notice that its network path died. Postgrex pings
  after 5 s without a message and gives the answer 15 s, so a dead path is replaced in about 20 s.
  """
  use ExUnit.Case, async: false

  alias ChalkSync.AgentCards.Fanout.PostgresNotifications, as: AgentCards
  alias ChalkSync.Database
  alias ChalkSync.Database.WorkWake
  alias ChalkSync.DocumentAnnotation
  alias ChalkSync.Fanout.PostgresNotifications, as: Heads
  alias ChalkSync.Presenting.Fanout, as: Presenting
  alias ChalkSync.ScreenAnnotation.Fanout, as: Annotation
  alias ChalkSync.ScreenAnnotation.Presence
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.SyncPostgres
  alias ChalkSync.UUID
  alias ChalkSync.WhiteboardV1.Fanout, as: Whiteboard

  @moduletag timeout: 90_000
  @idle_interval_ms 5_000

  setup do
    [connection] = SyncPostgres.start_connections(SyncPostgres.database_url!(), 1)
    {:ok, connection: connection, proxy: start_proxy()}
  end

  test "every listener that reconnects and then hears nothing is pinged", ctx do
    source = [url: SyncPostgres.database_url!(), source_id: UUID.generate()]

    listeners = [
      {Annotation, source},
      {Annotation, source ++ DocumentAnnotation.fanout_options()},
      {AgentCards, source},
      {Presenting, source},
      {WorkWake, source},
      worker(Heads, source),
      worker(Whiteboard, source)
    ]

    Enum.each(listeners, &start_supervised!/1)
    first = await_listeners(ctx.connection, length(listeners))
    terminate(ctx.connection, first)
    second = await_listeners(ctx.connection, length(listeners), first)

    Process.sleep(2 * @idle_interval_ms)
    now = listeners(ctx.connection)
    assert Map.keys(now) == Map.keys(second)

    unpinged =
      for {pid, {changed_at, query}} <- second, match?({^changed_at, _}, now[pid]), do: query

    assert unpinged == []
  end

  test "a listener whose path goes silent is replaced and wakes its sockets", ctx do
    source = [url: ctx.proxy.url, source_id: UUID.generate()]
    start_supervised!({Annotation, source})
    start_supervised!(worker(Whiteboard, source))
    first = await_listeners(ctx.connection, 2)
    terminate(ctx.connection, first)
    second = await_listeners(ctx.connection, 2, first)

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
    await_listeners(ctx.connection, 2, Map.merge(first, second))

    Presence.begin_refresh(identity)
    payload = "#{episode.tenant_id}:#{episode.space_id}:#{episode.episode_id}:control"
    notify(ctx.connection, "chalk_screen_annotation", payload)
    assert_receive :annotation_changed, 1_000
  end

  # A ping that falls due while the connection is down must not reach the missing connection.
  test "listeners outlive an outage longer than the idle interval", ctx do
    source = [url: ctx.proxy.url, source_id: UUID.generate()]
    owners = [start_supervised!({Annotation, source}), start_supervised!(worker(Heads, source))]
    first = await_listeners(ctx.connection, 2)
    references = Enum.map(owners, &Process.monitor/1)

    refuse(ctx.proxy, true)
    terminate(ctx.connection, first)
    Process.sleep(@idle_interval_ms + 1_000)
    refuse(ctx.proxy, false)

    await_listeners(ctx.connection, 2, first)
    for reference <- references, do: refute_received({:DOWN, ^reference, _, _, _})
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

  defp worker(module, options), do: %{id: module, start: {module, :start_link, [options]}}

  defp notify(connection, channel, payload),
    do: Postgrex.query!(connection, "select pg_notify($1, $2)", [channel, payload])

  defp terminate(connection, listeners) do
    for pid <- Map.keys(listeners),
        do: Postgrex.query!(connection, "select pg_terminate_backend($1)", [pid])
  end

  defp await_listeners(connection, count, gone \\ %{}) do
    Enum.find_value(1..200, fn _ ->
      found = Map.drop(listeners(connection), Map.keys(gone))
      if map_size(found) == count, do: found, else: Process.sleep(50) && nil
    end) || flunk("expected #{count} listeners, found #{inspect(listeners(connection))}")
  end

  defp listeners(connection) do
    %{rows: rows} =
      Postgrex.query!(
        connection,
        """
        select pid, state_change, query from pg_stat_activity
        where datname = current_database() and state = 'idle' and query ilike '%listen %' and pid <> pg_backend_pid()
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
