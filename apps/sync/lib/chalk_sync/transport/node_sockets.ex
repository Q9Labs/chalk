defmodule ChalkSync.Transport.NodeSockets do
  @moduledoc """
  Node-wide ceiling on live WebSockets of every kind, whether they arrive through the Tunnel or
  the direct proxy.

  `DirectLimits` bounds direct sockets per IP and per Tenant, but nothing else bounds the node, so
  a crowd through the Tunnel or many Tenants at once could open sockets until the BEAM outgrows the
  Sync container's memory limit and every class on the node drops at once. Past this ceiling the
  router refuses new upgrades with 503, and a socket that passed the router in the same instant as
  others closes with 1013 once it finds the node full. Clients back off and reconnect, and the
  sockets already open keep working.

  Each socket holds one entry in a duplicate-key Registry, which drops the entry when the socket
  process exits, so a crash frees its slot. Set the ceiling with `CHALK_SYNC_MAX_NODE_SOCKETS`.
  """

  alias ChalkSync.Transport.DirectLimits

  # Production has never run more than about 625 BEAM processes on its node, sockets included, so
  # this leaves wide room for growth while bounding what a flood of connections can hold.
  @default_max 5_000

  @type denial :: :node_socket_limit | :direct_limit

  def child_spec(_options) do
    Registry.child_spec(
      keys: :duplicate,
      name: __MODULE__,
      partitions: System.schedulers_online()
    )
  end

  @doc "Whether the node has room for one more socket, checked before the upgrade."
  @spec admit() :: :ok | {:error, :node_socket_limit}
  def admit, do: if(count() < max(), do: :ok, else: {:error, :node_socket_limit})

  @doc """
  Holds a slot for the calling socket process until it exits, plus its direct slot when it came
  through the direct proxy. An error means the socket must close.
  """
  @spec reserve(%{ip: String.t()} | nil) :: :ok | {:error, denial()}
  def reserve(direct) do
    {:ok, _owner} = Registry.register(__MODULE__, :socket, now())

    cond do
      count() > max() -> {:error, :node_socket_limit}
      direct == nil -> :ok
      DirectLimits.register(direct.ip) == :ok -> :ok
      true -> {:error, :direct_limit}
    end
  end

  @spec count() :: non_neg_integer()
  def count, do: Registry.count(__MODULE__)

  @doc "How long ago the newest of the open sockets came, or nil when none is open."
  @spec newest_age_ms() :: non_neg_integer() | nil
  def newest_age_ms do
    case Registry.select(__MODULE__, [{{:socket, :_, :"$1"}, [], [:"$1"]}]) do
      [] -> nil
      opened -> now() - Enum.max(opened)
    end
  end

  @doc "Whether this process is an open WebSocket."
  @spec held_by?(pid()) :: boolean()
  def held_by?(pid), do: Registry.keys(__MODULE__, pid) != []

  defp now, do: System.monotonic_time(:millisecond)
  defp max, do: Application.get_env(:chalk_sync, :max_node_sockets, @default_max)
end
