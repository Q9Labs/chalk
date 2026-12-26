defmodule ChalkSync.Transport.QueryCostTest do
  @moduledoc "The largest query a socket can open with must stay cheap to read."
  use ChalkSync.ServerCase, async: false

  import Plug.Test

  alias ChalkSync.TestWSClient, as: Client
  alias ChalkSync.Transport.Router

  # Bandit refuses a request line over 10,000 bytes. These keys leave room for the rest of the line.
  @query_bytes 9_950
  @heap_bytes 10 * 1_048_576
  @decode {Plug.Conn.Query, :decode, 3}
  @upgrade_headers [
    {"host", "sync.chalk.test"},
    {"connection", "Upgrade"},
    {"upgrade", "websocket"},
    {"sec-websocket-version", "13"},
    {"sec-websocket-key", Base.encode64("0123456789abcdef")}
  ]

  setup do
    query =
      Enum.map_join(0..400, "&", &"k#{&1}#{String.duplicate("[]", 31)}")
      |> binary_part(0, @query_bytes)

    {:ok, query: query}
  end

  test "the largest query of nested keys is answered, and a longer one is refused", ctx do
    assert {:ok, client} = Client.connect(ctx.port, "/v1/sync?" <> ctx.query)
    Client.close_tcp(client)

    assert {:error, _conn, %{status_code: 414}} =
             Client.connect(ctx.port, "/v1/sync?" <> ctx.query <> ctx.query)
  end

  test "it costs a request less than 10 MB, and is decoded once at most", ctx do
    :erlang.trace_pattern(@decode, true, [:call_count])
    on_exit(fn -> :erlang.trace_pattern(@decode, false, [:call_count]) end)

    for {path, decodes} <- [
          {"/v1/sync", 1},
          {"/v1/whiteboard", 1},
          {"/v1/screen-annotation/helper", 0}
        ] do
      :erlang.trace_pattern(@decode, :restart, [:call_count])
      assert {path, :upgraded} == {path, upgrade(path <> "?" <> ctx.query)}
      assert {path, {:call_count, decodes}} == {path, :erlang.trace_info(@decode, :call_count)}
    end
  end

  # The process is killed if its heap ever passes the limit, garbage included.
  defp upgrade(url) do
    limit = %{size: div(@heap_bytes, :erlang.system_info(:wordsize)), kill: true}

    {pid, reference} =
      spawn_monitor(fn ->
        Process.flag(:max_heap_size, limit)

        conn = Router.call(%{conn(:get, url) | req_headers: @upgrade_headers}, Router.init([]))
        exit({:shutdown, conn.state})
      end)

    receive do
      {:DOWN, ^reference, :process, ^pid, {:shutdown, state}} -> state
      {:DOWN, ^reference, :process, ^pid, reason} -> reason
    after
      5_000 -> flunk("the request did not finish")
    end
  end
end
