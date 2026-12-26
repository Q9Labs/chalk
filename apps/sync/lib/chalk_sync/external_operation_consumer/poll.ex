defmodule ChalkSync.ExternalOperationConsumer.Poll do
  @moduledoc """
  One poll of a lane, in its own process: claim a page, run it, and say when to poll again.
  """

  require Logger

  alias ChalkSync.Database.IdleBackoff
  alias ChalkSync.ExternalOperationConsumer.Execution
  alias ChalkSync.Telemetry

  @doc "Claims one page, runs it, and returns the time to wait for the next poll with the lane's new state."
  @spec run(map()) :: {non_neg_integer(), map()}
  def run(state) do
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

  @doc "The time a lane waits after failures in a row."
  @spec backoff(map()) :: pos_integer()
  def backoff(state) do
    backoff_delay(
      state.poll_interval_ms,
      state.max_backoff_ms,
      state.consecutive_failures
    )
  end

  defp backoff_delay(poll_interval_ms, _max_backoff_ms, 0), do: poll_interval_ms

  defp backoff_delay(poll_interval_ms, max_backoff_ms, consecutive_failures) do
    multiplier = Integer.pow(2, min(consecutive_failures - 1, 6))
    min(poll_interval_ms * multiplier, max_backoff_ms)
  end
end
