defmodule ChalkSync.ExternalOperationConsumer do
  @moduledoc """
  Bounded executor for durable provider-neutral external operations.

  PostgreSQL claims are the multi-node exclusion barrier. Adapter calls happen
  after the claim transaction and retain the stable external operation id.
  An operation whose call failed for certain is due again within 3 seconds for
  the first half minute, then after 6, 12, 24, 48 and 60 seconds. One whose call
  may still be running keeps its 60-second claim lease. Only confirmed or
  terminal outcomes are finalized.

  A node runs two lanes (see `child_specs/1`). The local lane claims operations
  that only change Sync's database, such as admission, so they never wait for a
  provider call. The provider lane claims the rest and runs a page of them with
  bounded concurrency, so one slow provider call delays only itself. Finalizers
  lock the Episode and the operation row in one transaction, so rows may run in
  any order and in parallel, as they already do across nodes.

  A lane whose queue is empty polls less often, and `ChalkSync.Database.WorkWake` sends `:wake` when
  an operation becomes due, so it starts at once. A wake that arrives mid-poll is kept and polls
  again as soon as that poll ends.

  A stopping Sync lets its lanes rest first (see `rest/1`). Without that, an operation it has claimed
  stays hidden from the Sync that takes over until the claim lease ends.
  """

  use GenServer

  require Logger

  alias ChalkSync.Database.IdleBackoff
  alias ChalkSync.ExternalOperationConsumer.Execution
  alias ChalkSync.ExternalOperationConsumer.Health
  alias ChalkSync.ProviderCall
  alias ChalkSync.Stateholder
  alias ChalkSync.Telemetry

  @local_page_size 32
  @default_max_backoff_ms 5_000
  @health_timeout_ms 500
  @give_back_limit_ms 2_000
  # A page of provider calls must finish inside the claim lease, so those lanes
  # claim one wave at a time. Local operations make no provider call.
  @lanes %{
    all: %{
      claim: :claim_operations,
      concurrency: 1,
      page_size: 1,
      provider_calls: true
    },
    local: %{
      claim: :claim_local_operations,
      concurrency: 4,
      page_size: @local_page_size,
      provider_calls: false
    },
    provider: %{
      claim: :claim_provider_operations,
      concurrency: 8,
      page_size: 8,
      provider_calls: true
    }
  }

  def start_link(options \\ []) do
    name = Keyword.get(options, :name, __MODULE__)
    GenServer.start_link(__MODULE__, options, name: name)
  end

  @doc "The two production lanes and their process names, for health checks."
  @spec lane_names() :: [local: atom(), provider: atom()]
  def lane_names, do: [local: lane_name(:local), provider: lane_name(:provider)]

  @doc false
  def lane_specs, do: @lanes

  @doc "Child specs for the local and provider lanes. `options` apply to both."
  @spec child_specs(keyword()) :: [Supervisor.child_spec()]
  def child_specs(options) do
    for lane <- [:local, :provider] do
      Supervisor.child_spec(
        {__MODULE__, Keyword.merge(options, lane: lane, name: lane_name(lane))},
        id: lane_name(lane)
      )
    end
  end

  defp lane_name(lane),
    do: Module.concat(__MODULE__, lane |> Atom.to_string() |> Macro.camelize())

  @spec health(GenServer.server()) :: map()
  def health(server \\ __MODULE__), do: GenServer.call(server, :health, @health_timeout_ms)

  @doc "Claims nothing more from now on."
  @spec rest([GenServer.server()]) :: :ok
  def rest(lanes \\ Keyword.values(lane_names())),
    do: Enum.each(lanes, &GenServer.cast(&1, :rest))

  @doc """
  Waits until resting lanes have finished what they claimed. At the time given they end the calls that still run and
  give those operations back, so that the next Sync runs them within seconds.
  """
  @spec await_rested([GenServer.server()], integer()) :: :ok
  def await_rested(lanes \\ Keyword.values(lane_names()), until_ms) do
    lanes
    |> Task.async_stream(&await_lane_rested(&1, until_ms), timeout: :infinity)
    |> Stream.run()
  end

  defp await_lane_rested(lane, until_ms) do
    left_ms = max(until_ms - System.monotonic_time(:millisecond), 0)
    GenServer.call(lane, {:await_rested, left_ms}, left_ms + @give_back_limit_ms)
  catch
    :exit, _reason -> :ok
  end

  @impl GenServer
  def init(options) do
    poll_interval_ms = Keyword.fetch!(options, :poll_interval_ms)
    lane = Map.fetch!(@lanes, Keyword.get(options, :lane, :all))

    state = %{
      lane: self(),
      page_size: Keyword.get(options, :page_size, lane.page_size),
      concurrency: lane.concurrency,
      adapter_timeout_ms:
        Keyword.get(options, :adapter_timeout_ms, ProviderCall.default_timeout_ms()),
      poll_interval_ms: poll_interval_ms,
      max_backoff_ms: Keyword.get(options, :max_backoff_ms, @default_max_backoff_ms),
      claim_operations:
        Keyword.get(options, :claim_operations, Function.capture(Stateholder, lane.claim, 1)),
      media_plane: Keyword.get(options, :media_plane),
      recording_plane: Keyword.get(options, :recording_plane),
      last_success_at_ms: nil,
      consecutive_failures: 0,
      confirmed_count: 0,
      terminal_failure_count: 0,
      retained_pending_count: 0,
      active_work: nil,
      empty_polls: 0,
      poll_timer: nil,
      wake_pending: false,
      resting: false,
      rest_waiter: nil
    }

    send(self(), :poll)
    {:ok, state}
  end

  @impl GenServer
  def handle_call(:health, _from, state), do: {:reply, Health.health_snapshot(state), state}

  def handle_call({:await_rested, _left_ms}, _from, %{active_work: nil} = state),
    do: {:reply, :ok, state}

  def handle_call({:await_rested, left_ms}, from, state) do
    Process.send_after(self(), :give_back, left_ms)
    {:noreply, %{state | rest_waiter: from}}
  end

  @impl GenServer
  def handle_cast(:rest, state), do: {:noreply, %{state | resting: true}}

  @impl GenServer
  def handle_info(message, %{resting: true, active_work: nil} = state)
      when message in [:poll, :wake],
      do: {:noreply, state}

  def handle_info(:poll, %{active_work: nil} = state) do
    cancel_poll_timer(state)
    owner = self()
    work_id = make_ref()
    worker_state = %{state | active_work: nil}

    {pid, monitor_ref} =
      spawn_monitor(fn ->
        send(owner, {:poll_result, work_id, self(), poll(worker_state)})
      end)

    active_work = %{
      id: work_id,
      pid: pid,
      monitor_ref: monitor_ref,
      started_at_ms: System.monotonic_time(:millisecond),
      claimed: []
    }

    {:noreply, %{state | active_work: active_work, poll_timer: nil}}
  end

  def handle_info(:poll, state), do: {:noreply, state}

  def handle_info({:claimed, pid, operations}, %{active_work: %{pid: pid} = work} = state),
    do: {:noreply, %{state | active_work: %{work | claimed: operations}}}

  def handle_info(:give_back, %{active_work: %{} = work} = state) do
    Process.demonitor(work.monitor_ref, [:flush])
    Process.exit(work.pid, :kill)
    Execution.give_back(work.claimed)
    {:noreply, report_rested(%{state | active_work: nil})}
  end

  def handle_info(:give_back, state), do: {:noreply, state}

  # A failing lane keeps its backoff; its next poll finds the new work anyway.
  def handle_info(:wake, %{consecutive_failures: failures} = state) when failures > 0,
    do: {:noreply, state}

  def handle_info(:wake, %{active_work: nil} = state),
    do: handle_info(:poll, %{state | empty_polls: 0})

  def handle_info(:wake, state), do: {:noreply, %{state | wake_pending: true}}

  def handle_info(
        {:poll_result, work_id, pid, {delay, next}},
        %{active_work: %{id: work_id, pid: pid, monitor_ref: monitor_ref}} = state
      ) do
    Process.demonitor(monitor_ref, [:flush])

    # The worker's state predates any wake that arrived while it ran.
    {delay, next} =
      if state.wake_pending and next.consecutive_failures == 0,
        do: {0, %{next | empty_polls: 0}},
        else: {delay, next}

    next = %{
      next
      | active_work: nil,
        wake_pending: false,
        resting: state.resting,
        rest_waiter: state.rest_waiter
    }

    {:noreply, next |> report_rested() |> schedule_poll(delay)}
  end

  def handle_info(
        {:DOWN, monitor_ref, :process, pid, reason},
        %{active_work: %{pid: pid, monitor_ref: monitor_ref}} = state
      ) do
    Telemetry.execute([:external_operation, :poll], %{}, %{outcome: :failure})
    Logger.warning("sync external operation worker stopped: reason=#{inspect(reason)}")

    next = %{
      state
      | active_work: nil,
        wake_pending: false,
        consecutive_failures: state.consecutive_failures + 1
    }

    {:noreply, next |> report_rested() |> schedule_poll(backoff(next))}
  end

  def handle_info({:poll_result, _work_id, _pid, _result}, state), do: {:noreply, state}
  def handle_info({:DOWN, _monitor_ref, :process, _pid, _reason}, state), do: {:noreply, state}

  @impl GenServer
  def terminate(_reason, %{active_work: nil}), do: :ok

  def terminate(_reason, %{active_work: %{pid: pid, monitor_ref: monitor_ref}}) do
    Process.demonitor(monitor_ref, [:flush])
    Process.exit(pid, :shutdown)
    :ok
  end

  defp report_rested(state) do
    if state.rest_waiter, do: GenServer.reply(state.rest_waiter, :ok)
    %{state | rest_waiter: nil}
  end

  defp poll(state) do
    case state.claim_operations.(state.page_size) do
      {:ok, operations} ->
        send(state.lane, {:claimed, self(), operations})
        {counts, failures} = Execution.execute_page(operations, state)

        Telemetry.execute(
          [:external_operation, :poll],
          %{count: length(operations)},
          %{outcome: if(failures == 0, do: :success, else: :operation_failure)}
        )

        consecutive_failures = if failures == 0, do: 0, else: state.consecutive_failures + 1

        next =
          state
          |> Map.put(:last_success_at_ms, System.monotonic_time(:millisecond))
          |> Map.put(:consecutive_failures, consecutive_failures)
          |> increment_counts(counts)

        case {length(operations), failures} do
          {count, 0} when count == state.page_size -> {0, %{next | empty_polls: 0}}
          {0, 0} -> idle(next)
          _partial_or_failed -> {backoff(next), %{next | empty_polls: 0}}
        end

      {:retryable, reason} ->
        Telemetry.execute([:external_operation, :poll], %{}, %{outcome: :failure})
        Logger.warning("sync external operation discovery unavailable: reason=#{reason}")
        next = %{state | consecutive_failures: state.consecutive_failures + 1}
        {backoff(next), next}
    end
  end

  defp increment_counts(state, counts) do
    %{
      state
      | confirmed_count: state.confirmed_count + counts.confirmed,
        terminal_failure_count: state.terminal_failure_count + counts.terminal_failure,
        retained_pending_count: state.retained_pending_count + counts.pending
    }
  end

  defp idle(state) do
    empty_polls = state.empty_polls + 1

    {IdleBackoff.idle_delay(state.poll_interval_ms, empty_polls),
     %{state | empty_polls: empty_polls}}
  end

  defp schedule_poll(state, delay),
    do: %{state | poll_timer: Process.send_after(self(), :poll, delay)}

  defp cancel_poll_timer(%{poll_timer: nil}), do: :ok
  defp cancel_poll_timer(%{poll_timer: timer}), do: Process.cancel_timer(timer)

  defp backoff(state) do
    backoff_delay(
      state.poll_interval_ms,
      state.max_backoff_ms,
      state.consecutive_failures
    )
  end

  @doc false
  @spec backoff_delay(pos_integer(), pos_integer(), non_neg_integer()) :: pos_integer()
  def backoff_delay(poll_interval_ms, _max_backoff_ms, 0), do: poll_interval_ms

  def backoff_delay(poll_interval_ms, max_backoff_ms, consecutive_failures) do
    multiplier = Integer.pow(2, min(consecutive_failures - 1, 6))
    min(poll_interval_ms * multiplier, max_backoff_ms)
  end
end
