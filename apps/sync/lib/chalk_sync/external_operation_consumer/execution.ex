defmodule ChalkSync.ExternalOperationConsumer.Execution do
  @moduledoc """
  Runs claimed external operations to a confirmed or terminal outcome.
  """

  require Logger
  alias ChalkSync.ExternalOperationConsumer.Dispatch
  alias ChalkSync.ProviderCall
  alias ChalkSync.Stateholder
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.Stateholder.ExternalOperation
  alias ChalkSync.Stateholder.OperationTable
  alias ChalkSync.Telemetry
  require OperationTable

  @max_attempts 100
  # The database sets the time after the lane reads the clock, so the lane wakes a little later.
  @wake_slack_ms 50

  @doc false
  @spec execute_operation(
          EpisodeKey.t(),
          ExternalOperation.t(),
          {module(), term()} | nil,
          {module(), term()} | nil,
          (EpisodeKey.t(), String.t(), tuple() -> term()),
          pos_integer()
        ) :: :confirmed | :terminal_failure | :pending | :retry_soon | :finalization_failure
  def execute_operation(
        episode,
        operation,
        media_plane,
        recording_plane,
        finalize,
        adapter_timeout_ms \\ ProviderCall.default_timeout_ms()
      )
      when is_function(finalize, 3) and is_integer(adapter_timeout_ms) and
             adapter_timeout_ms > 0 do
    result =
      if ExternalOperation.leave_cleanup?(operation) and operation.attempt_count >= @max_attempts,
        do: {:terminal_failure, :retry_exhausted},
        else:
          Dispatch.dispatch_with_context(
            episode,
            operation,
            media_plane,
            recording_plane,
            adapter_timeout_ms
          )

    settle(episode, operation, result, finalize)
  end

  defp settle(episode, operation, {:confirmed, authority}, finalize),
    do: finalize_confirmed(episode, operation, authority, finalize)

  defp settle(
         _episode,
         %{name: name} = operation,
         {:terminal_failure, reason},
         _finalize
       )
       when OperationTable.is_role_stop_name(name),
       do: keep_role_stop_pending(operation, reason)

  defp settle(episode, operation, {:terminal_failure, reason}, finalize),
    do: finalize_terminal_failure(episode, operation, reason, finalize)

  defp settle(_episode, %{name: name}, :pending, _finalize)
       when OperationTable.is_role_stop_name(name),
       do: :pending

  defp settle(episode, operation, :pending, finalize) do
    if operation.attempt_count >= @max_attempts,
      do: finalize_terminal_failure(episode, operation, :retry_exhausted, finalize),
      else: :pending
  end

  # The attempt count stops at the maximum, so from there it cannot prove that the claim is still ours.
  defp settle(episode, operation, :retry_soon, finalize) do
    case settle(episode, operation, :pending, finalize) do
      :pending when operation.attempt_count < @max_attempts -> :retry_soon
      result -> result
    end
  end

  # A person lost the right to publish or to receive, so Sync asks the SFU to stop it until the SFU
  # confirms. Giving up would leave the media flowing with nothing left to stop it, and a failed
  # stop would reject a role change that has already taken effect.
  defp keep_role_stop_pending(operation, reason) do
    Logger.warning(
      "sync external operation role stop stays pending: " <>
        "operation=#{operation.external_operation_id} reason=#{reason}"
    )

    :pending
  end

  defp finalize_confirmed(episode, operation, authority, finalize) do
    case finalize.(episode, operation.external_operation_id, {:confirmed, authority}) do
      {:ok, _decision} -> :confirmed
      result -> finalization_failure(operation.name, result)
    end
  end

  defp finalize_terminal_failure(episode, operation, reason, finalize) do
    case finalize.(episode, operation.external_operation_id, {:failed, reason}) do
      {:ok, _decision} -> :terminal_failure
      result -> finalization_failure(operation.name, result)
    end
  end

  defp finalization_failure(operation, result) do
    Logger.warning(
      "sync external operation finalization unavailable: operation=#{operation} " <>
        "result=#{inspect(result)}"
    )

    :finalization_failure
  end

  @doc "Runs a claimed page with the lane's concurrency; returns counts by outcome and the finalization failures."
  def execute_page(operations, state) do
    operations
    |> Task.async_stream(&execute_claimed(&1, state),
      max_concurrency: state.concurrency,
      ordered: false,
      timeout: :infinity
    )
    |> Enum.reduce({%{confirmed: 0, terminal_failure: 0, pending: 0}, 0}, fn
      {:ok, :confirmed}, {counts, failures} ->
        {%{counts | confirmed: counts.confirmed + 1}, failures}

      {:ok, :terminal_failure}, {counts, failures} ->
        {%{counts | terminal_failure: counts.terminal_failure + 1}, failures}

      {:ok, :pending}, {counts, failures} ->
        {%{counts | pending: counts.pending + 1}, failures}

      {:ok, :finalization_failure}, {counts, failures} ->
        {counts, failures + 1}
    end)
  end

  defp execute_claimed({episode, operation}, state) do
    started_at = System.monotonic_time()

    result =
      execute_operation(
        episode,
        operation,
        state.media_plane,
        state.recording_plane,
        &Stateholder.finalize_operation/3,
        state.adapter_timeout_ms
      )
      |> schedule_retry(episode, operation, state.lane)

    report_result(operation.name, result, started_at)
    result
  end

  # Without this the operation waits for its claim lease to run out. That is still what happens when
  # the database cannot take the earlier time.
  defp schedule_retry(:retry_soon, episode, operation, lane) do
    case Stateholder.retry_operation_soon(episode, operation) do
      {:ok, seconds} ->
        # No notification announces a time that arrives, and an idle lane may poll 2 s late.
        Process.send_after(lane, :wake, seconds * 1_000 + @wake_slack_ms)

      {:retryable, reason} ->
        Logger.warning(
          "sync external operation keeps its claim lease: " <>
            "operation=#{operation.external_operation_id} reason=#{reason}"
        )
    end

    :pending
  end

  defp schedule_retry(result, _episode, _operation, _lane), do: result

  @doc """
  Makes claimed operations due again soon. One that is finished by now, or that somebody else has claimed since, stays
  as it is.
  """
  def give_back(operations) do
    for {episode, operation} <- operations, operation.attempt_count < @max_attempts do
      Stateholder.retry_operation_soon(episode, operation)
    end

    :ok
  end

  defp report_result(operation, result, started_at) do
    Telemetry.execute(
      [:external_operation, :execution],
      %{
        count: 1,
        duration_us:
          System.convert_time_unit(
            System.monotonic_time() - started_at,
            :native,
            :microsecond
          )
      },
      %{operation: operation, outcome: result}
    )
  end
end
