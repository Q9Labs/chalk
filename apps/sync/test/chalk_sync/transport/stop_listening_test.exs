defmodule ChalkSync.Transport.StopListeningTest do
  use ChalkSync.ServerCase, async: true

  test "a stopping Sync refuses new connections and keeps answering the open ones", %{
    port: port,
    listener: listener
  } do
    open = connect!(port)
    assert get(open, "/healthz") =~ "HTTP/1.1 200"

    assert :ok = ChalkSync.Application.stop_listening(listener)

    assert {:error, :econnrefused} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary])
    assert get(open, "/healthz") =~ "HTTP/1.1 200"
  end

  test "a Sync without a listener stops as well" do
    assert :ok = ChalkSync.Application.stop_listening(:no_such_listener)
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
