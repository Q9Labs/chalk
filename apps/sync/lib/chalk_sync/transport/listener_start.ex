defmodule ChalkSync.Transport.ListenerStart do
  @moduledoc """
  Holds the listener back at boot until this Sync takes sockets. During a deploy two copies answer to one name, and the
  tunnel dials them in turn. It goes on to the other copy at once when one refuses the connection, but not when one
  answers 503. A Sync that does not get there in time listens all the same, so its readiness can say what is wrong.
  """

  alias ChalkSync.Operations

  def child_spec(options),
    do: %{id: __MODULE__, start: {__MODULE__, :wait, [options]}, restart: :temporary}

  @spec wait(keyword()) :: :ignore
  def wait(options \\ []) do
    _served = Operations.await_serving(Keyword.get(options, :timeout_ms, 10_000))
    :ignore
  end
end
