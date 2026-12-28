defmodule ChalkSync.Database.WorkWake do
  @moduledoc """
  Wakes the lifecycle and external-operation consumers when their queues gain work, and the runtime
  switches when an operator or the API changes one, so all of them can poll slowly while nothing
  happens.

  API migrations' triggers NOTIFY `chalk_sync_work` when a row in `sync_lifecycle_intents` or
  `sync_external_operations` becomes pending and due, and when a switch table changes, with the
  table name as the payload. The notification is sent on commit, so a woken process always sees the
  row.

  A notification sent while LISTEN is down is lost, so every time LISTEN is (re)established every
  consumer and switch on this node reads once. A row that becomes due later with no write (a retry's
  `next_attempt_at`) sends nothing either, so the consumers still poll as a safety net, backing off
  while their queues stay empty (`ChalkSync.Database.IdleBackoff`).
  """

  use GenServer

  alias ChalkSync.Database.Listener
  alias ChalkSync.ExternalOperationConsumer
  alias ChalkSync.LifecycleConsumer
  alias ChalkSync.Presenting
  alias ChalkSync.ScreenAnnotation

  @channel "chalk_sync_work"

  def start_link(options),
    do: GenServer.start_link(__MODULE__, options, name: Keyword.get(options, :name, __MODULE__))

  def channel, do: @channel

  @impl true
  def init(options) do
    :ok = Listener.subscribe([@channel], Keyword.get(options, :listener, Listener))
    {:ok, nil}
  end

  @impl true
  def handle_info({Listener, :ready}, state) do
    wake(lifecycle_consumers() ++ external_operation_consumers() ++ switches())
    {:noreply, state}
  end

  def handle_info({Listener, :offline}, state), do: {:noreply, state}

  def handle_info({Listener, @channel, table}, state) do
    case table do
      "sync_lifecycle_intents" -> wake(lifecycle_consumers())
      "sync_external_operations" -> wake(external_operation_consumers())
      "screen_annotation_settings" -> wake([ScreenAnnotation.Availability])
      "presenting_" <> _table -> wake([Presenting.Availability])
      _other -> :ok
    end

    {:noreply, state}
  end

  defp lifecycle_consumers, do: [LifecycleConsumer]
  defp external_operation_consumers, do: Keyword.values(ExternalOperationConsumer.lane_names())

  defp switches, do: [ScreenAnnotation.Availability, Presenting.Availability]

  defp wake(names) do
    for name <- names, pid = Process.whereis(name), do: send(pid, :wake)
    :ok
  end
end
