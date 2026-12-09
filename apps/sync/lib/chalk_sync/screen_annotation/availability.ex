defmodule ChalkSync.ScreenAnnotation.Availability do
  @moduledoc """
  One runtime switch read per Sync node; annotation sockets only read its local cache.

  A failed read keeps the last answer for a few seconds, so a database blip does not flip the switch.
  """

  use GenServer

  alias ChalkSync.Database

  @poll_ms 1_000
  @max_age_ms 2 * @poll_ms + 2_000

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  def enabled? do
    case :ets.whereis(__MODULE__) do
      :undefined ->
        not Application.fetch_env!(:chalk_sync, :database_workers) and default_enabled?()

      table ->
        case :ets.lookup(table, :enabled_until) do
          [{:enabled_until, until}] -> System.monotonic_time(:millisecond) < until
          [] -> false
        end
    end
  rescue
    ArgumentError -> false
  end

  @impl true
  def init(_opts) do
    :ets.new(__MODULE__, [:named_table, :protected, read_concurrency: true])
    {:ok, default_enabled?(), {:continue, :poll}}
  end

  @impl true
  def handle_continue(:poll, default), do: refresh(default)

  @impl true
  def handle_info(:poll, default), do: refresh(default)

  defp refresh(default) do
    case read_enabled(default) do
      {:ok, true} ->
        until = System.monotonic_time(:millisecond) + @max_age_ms
        :ets.insert(__MODULE__, {:enabled_until, until})

      {:ok, false} ->
        :ets.delete(__MODULE__, :enabled_until)

      :error ->
        :ok
    end

    Process.send_after(self(), :poll, @poll_ms)
    {:noreply, default}
  end

  defp read_enabled(default) do
    Database.guard(
      fn ->
        case Database.bounded_read(
               Database.connection_for(:background),
               "select coalesce((select enabled from screen_annotation_settings where singleton), $1)",
               [default]
             ) do
          {:ok, %{rows: [[enabled]]}} -> {:ok, enabled}
          {:error, _reason} -> :error
        end
      end,
      :error
    )
  end

  defp default_enabled?, do: Application.fetch_env!(:chalk_sync, :screen_annotation_default)
end
