defmodule ChalkSync.Transport.NodeSocketsTest do
  use ChalkSync.ServerCase, async: false

  alias ChalkSync.TestWSClient
  alias ChalkSync.Transport.NodeSockets
  alias ChalkSync.Transport.SocketWhiteboardV1

  setup do
    previous = Application.get_env(:chalk_sync, :max_node_sockets)

    on_exit(fn ->
      if previous,
        do: Application.put_env(:chalk_sync, :max_node_sockets, previous),
        else: Application.delete_env(:chalk_sync, :max_node_sockets)
    end)
  end

  test "a full node refuses new sockets with 503, keeps the open ones and admits again once one leaves",
       %{port: port} do
    Application.put_env(:chalk_sync, :max_node_sockets, NodeSockets.count() + 1)

    assert {:ok, open} = TestWSClient.connect(port, "/v1/whiteboard")
    wait_until(fn -> NodeSockets.admit() == {:error, :node_socket_limit} end)

    assert {:error, _conn, %Mint.WebSocket.UpgradeFailureError{status_code: 503}} =
             TestWSClient.connect(port, "/v1/whiteboard")

    assert {:error, _conn, %Mint.WebSocket.UpgradeFailureError{status_code: 503}} =
             TestWSClient.connect(port, "/v1/sync")

    # The open socket is untouched: it still waits for its hello rather than closing.
    assert {:error, :timeout} = TestWSClient.recv(open, 200)

    TestWSClient.close_tcp(open)
    wait_until(fn -> NodeSockets.admit() == :ok end)
    assert {:ok, _client} = TestWSClient.connect(port, "/v1/whiteboard")
  end

  test "a socket that passed the router as the node filled closes with 1013" do
    Application.put_env(:chalk_sync, :max_node_sockets, NodeSockets.count())

    assert {:ok, state} = SocketWhiteboardV1.init(%{})
    assert_received {:refused, :node_socket_limit}

    assert {:stop, :normal, {1013, "try again later"}, %{terminal: %{reason: :node_socket_limit}}} =
             SocketWhiteboardV1.handle_info({:refused, :node_socket_limit}, state)
  end

  test "a socket's slot is freed when its process exits, even on a crash" do
    before = NodeSockets.count()
    parent = self()

    {pid, monitor} =
      spawn_monitor(fn ->
        send(parent, {:reserved, NodeSockets.reserve(nil)})
        exit(:crash)
      end)

    assert_receive {:reserved, :ok}
    assert_receive {:DOWN, ^monitor, :process, ^pid, :crash}
    wait_until(fn -> NodeSockets.count() == before end)
  end

  defp wait_until(condition, attempts \\ 100) do
    cond do
      condition.() ->
        :ok

      attempts == 0 ->
        flunk("condition never held")

      true ->
        Process.sleep(10)
        wait_until(condition, attempts - 1)
    end
  end
end
