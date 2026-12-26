defmodule ChalkSync.Database.WorkWake do
  @moduledoc """
  Wakes the lifecycle and external-operation consumers when their queues gain work, and the runtime
  switches when an operator or the API changes one, so all of them can poll slowly while nothing
  happens.

  API migrations' triggers NOTIFY `chalk_sync_work` when a row in `sync_lifecycle_intents`
  or `sync_external_operations` becomes pending and due, and when a switch table changes, with the table name as the payload. The
  notification is sent on commit, so a woken process always sees the row.

  A notification sent while LISTEN is down is lost, so every time LISTEN is (re)established every
  consumer and switch on this node reads once. A row that becomes due later with no write (a retry's
  `next_attempt_at`) sends nothing either, so the consumers still poll as a safety net, backing off
  while their queues stay empty (`ChalkSync.Database.IdleBackoff`).
  """

  @behaviour Postgrex.SimpleConnection

  alias ChalkSync.Database
  alias ChalkSync.ExternalOperationConsumer
  alias ChalkSync.LifecycleConsumer
  alias ChalkSync.Presenting
  alias ChalkSync.ScreenAnnotation
  alias Postgrex.SimpleConnection

  @channel "chalk_sync_work"

  def child_spec(options), do: %{id: __MODULE__, start: {__MODULE__, :start_link, [options]}}

  def start_link(options) do
    {:ok, opts} = Database.listener_options(Keyword.fetch!(options, :url))

    SimpleConnection.start_link(
      __MODULE__,
      opts,
      Keyword.merge(opts,
        name: Keyword.get(options, :name, __MODULE__),
        sync_connect: false
      )
    )
  end

  @impl true
  def init(opts), do: {:ok, opts}

  @impl true
  def handle_connect(opts), do: {:query, "LISTEN #{@channel}", opts}

  @impl true
  def handle_result([%{command: :listen}], opts) do
    wake(lifecycle_consumers() ++ external_operation_consumers() ++ switches())
    {:noreply, opts}
  end

  def handle_result(%Postgrex.Error{} = error, _opts), do: raise(error)

  @impl true
  def handle_disconnect(opts), do: {:noreply, opts}

  @impl true
  def notify(@channel, "sync_lifecycle_intents", _opts), do: wake(lifecycle_consumers())

  def notify(@channel, "sync_external_operations", _opts),
    do: wake(external_operation_consumers())

  def notify(@channel, "screen_annotation_settings", _opts),
    do: wake([ScreenAnnotation.Availability])

  def notify(@channel, "presenting_" <> _table, _opts), do: wake([Presenting.Availability])

  def notify(_channel, _payload, _opts), do: :ok

  defp lifecycle_consumers, do: [LifecycleConsumer]
  defp external_operation_consumers, do: Keyword.values(ExternalOperationConsumer.lane_names())

  defp switches, do: [ScreenAnnotation.Availability, Presenting.Availability]

  defp wake(names) do
    for name <- names, pid = Process.whereis(name), do: send(pid, :wake)
    :ok
  end
end
