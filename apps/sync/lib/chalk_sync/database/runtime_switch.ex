defmodule ChalkSync.Database.RuntimeSwitch do
  @moduledoc """
  One on/off switch kept in the database and cached per Sync node, so sockets never read it themselves.

  `ChalkSync.Database.WorkWake` sends `:wake` when a table behind the switch changes, and the switch is read again
  at once. The slow poll only covers a notification that was lost. A failed read is tried again after a second and
  keeps the last answer until `@max_age_ms`, so a database blip does not flip the switch.
  """

  use GenServer

  @poll_ms 15_000
  @retry_ms 1_000
  @max_age_ms @poll_ms + 5_000

  @doc """
  Options: `:name` (also the cache table), `:read`, which returns `{:ok, boolean}` or `:error`, and `:changed`,
  called when the answer sockets see has changed.
  """
  def start_link(options),
    do: GenServer.start_link(__MODULE__, options, name: Keyword.fetch!(options, :name))

  @doc "The cached answer, or `:not_running` on a node that does not run the switch."
  @spec enabled?(atom()) :: boolean() | :not_running
  def enabled?(name) do
    case :ets.whereis(name) do
      :undefined -> :not_running
      table -> cached?(table)
    end
  rescue
    ArgumentError -> false
  end

  @impl true
  def init(options) do
    name = Keyword.fetch!(options, :name)
    :ets.new(name, [:named_table, :protected, read_concurrency: true])

    state = %{
      name: name,
      read: Keyword.fetch!(options, :read),
      changed: Keyword.get(options, :changed, fn -> :ok end),
      previous: nil,
      timer: nil
    }

    {:ok, state, {:continue, :read}}
  end

  @impl true
  def handle_continue(:read, state), do: {:noreply, refresh(state)}

  @impl true
  def handle_info(message, state) when message in [:poll, :wake] do
    if state.timer, do: Process.cancel_timer(state.timer)
    {:noreply, refresh(state)}
  end

  defp refresh(%{name: name, previous: previous} = state) do
    delay = store(name, state.read.())

    # Compared as sockets see it, so a last answer that ages out during an outage still counts as a change.
    enabled = cached?(name)
    if previous != nil and enabled != previous, do: state.changed.()
    %{state | previous: enabled, timer: Process.send_after(self(), :poll, delay)}
  end

  defp store(name, {:ok, true}) do
    :ets.insert(name, {:enabled_until, System.monotonic_time(:millisecond) + @max_age_ms})
    @poll_ms
  end

  defp store(name, {:ok, false}) do
    :ets.delete(name, :enabled_until)
    @poll_ms
  end

  defp store(_name, :error), do: @retry_ms

  defp cached?(table) do
    case :ets.lookup(table, :enabled_until) do
      [{:enabled_until, until}] -> System.monotonic_time(:millisecond) < until
      [] -> false
    end
  end
end
