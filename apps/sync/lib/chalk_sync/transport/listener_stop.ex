defmodule ChalkSync.Transport.ListenerStop do
  @moduledoc """
  Closes the listening port and every connection that is not a WebSocket. A stopping Sync calls it before it closes its
  sockets, so a client that dials again is refused at once and reaches the Sync that takes over, instead of being
  answered 503 here until its retries slow down. The connections matter as much as the port: the tunnel keeps idle ones
  open and would send new clients down them. A request being answered on one is answered first.
  """

  alias ChalkSync.Transport.NodeSockets

  @spec stop(Supervisor.supervisor()) :: :ok
  def stop(listener) do
    # A supervisor that is not there, as in a node without a listener or one that stops while booting, has no port open.
    with pid when is_pid(pid) <- GenServer.whereis(listener),
         _suspended = ThousandIsland.suspend(pid),
         {:ok, connections} <- ThousandIsland.connection_pids(pid) do
      connections
      |> Enum.reject(&NodeSockets.held_by?/1)
      |> Task.async_stream(&end_connection/1,
        max_concurrency: 100,
        timeout: 500,
        on_timeout: :kill_task
      )
      |> Stream.run()
    end

    :ok
  catch
    :exit, _reason -> :ok
  end

  defp end_connection(pid) do
    GenServer.stop(pid, :shutdown)
  catch
    # It closed by itself in the meantime.
    :exit, _reason -> :ok
  end
end
