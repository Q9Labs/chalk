defmodule ChalkSync.Transport.StopListeningTest do
  use ChalkSync.ServerCase, async: false

  alias ChalkSync.TestWSClient
  alias ChalkSync.Transport.ListenerStop
  alias ChalkSync.Transport.NodeSockets

  test "a stopping Sync refuses new connections, ends the idle ones and keeps its sockets", %{
    port: port,
    listener: listener
  } do
    idle = connect!(port)
    assert get(idle, "/healthz") =~ "HTTP/1.1 200"
    before = NodeSockets.count()
    assert {:ok, socket} = TestWSClient.connect(port, "/v1/whiteboard")
    wait_until(fn -> NodeSockets.count() == before + 1 end)

    assert :ok = ListenerStop.stop(listener)

    # On a busy machine the port can still be closing, which resets the connection.
    assert {:error, refused} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary])
    assert refused in [:econnrefused, :econnreset]

    # What a proxy sent down this connection would be answered 503 for as long as this Sync takes to stop.
    assert {:error, :closed} = :gen_tcp.recv(idle, 0, 2_000)
    assert {:error, :timeout} = TestWSClient.recv(socket, 200)
  end

  test "a Sync without a listener stops as well" do
    assert :ok = ListenerStop.stop(:no_such_listener)
  end

  defp wait_until(condition, attempts \\ 100) do
    cond do
      condition.() -> :ok
      attempts == 0 -> flunk("condition never held")
      true -> Process.sleep(10) && wait_until(condition, attempts - 1)
    end
  end

  defp connect!(port) do
    {:ok, socket} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false])
    socket
  end

  defp get(socket, path) do
    :ok = :gen_tcp.send(socket, "GET #{path} HTTP/1.1\r\nhost: localhost\r\n\r\n")
    {:ok, response} = :gen_tcp.recv(socket, 0, 2_000)
    response
  end
end
