defmodule ChalkSync.LifecycleConsumer do
  @moduledoc """
  Bounded, idempotent delivery loop for API-created lifecycle intents.

  Discovery holds no row locks. Each returned ID is applied by the Stateholder
  through the same Episode control lock used by commands. Concurrent nodes may
  discover the same ID; the durable intent status makes the result idempotent.

  While no intent is pending the consumer polls less often, and `ChalkSync.Database.WorkWake` sends
  `:wake` when the API commits one, so it is applied at once.
  """

  use GenServer

  require Logger

  alias ChalkSync.Database.IdleBackoff
  alias ChalkSync.Episodes.Coordinator
  alias ChalkSync.Stateholder
  alias ChalkSync.Telemetry

  @default_poll_interval_ms 100
  @default_page_size 32

  def start_link(options \\ []) do
    name = Keyword.get(options, :name, __MODULE__)
    GenServer.start_link(__MODULE__, options, name: name)
  end

  @spec health(GenServer.server()) :: map()
  def health(server \\ __MODULE__), do: GenServer.call(server, :health)

  @impl GenServer
  def init(options) do
    state = %{
      page_size: Keyword.get(options, :page_size, @default_page_size),
      poll_interval_ms: Keyword.get(options, :poll_interval_ms, @default_poll_interval_ms),
      last_success_at_ms: nil,
      consecutive_failures: 0,
      applied_count: 0,
      empty_polls: 0,
      poll_timer: nil
    }

    send(self(), :poll)
    {:ok, state}
  end

  @impl GenServer
  def handle_call(:health, _from, state), do: {:reply, state, state}

  @impl GenServer
  def handle_info(:poll, state) do
    if state.poll_timer, do: Process.cancel_timer(state.poll_timer)
    {delay, state} = poll(state)
    {:noreply, %{state | poll_timer: Process.send_after(self(), :poll, delay)}}
  end

  # A failing consumer keeps its cadence; its next poll finds the new intent anyway.
  def handle_info(:wake, %{consecutive_failures: 0} = state),
    do: handle_info(:poll, %{state | empty_polls: 0})

  def handle_info(:wake, state), do: {:noreply, state}

  defp poll(state) do
    case Stateholder.pending_lifecycle_intents(state.page_size) do
      {:ok, intents} ->
        {applied, failures, recording_failures} = apply_page(intents)

        Telemetry.execute(
          [:lifecycle, :poll],
          %{bytes: 0},
          %{outcome: poll_outcome(failures, recording_failures)}
        )

        next = %{
          state
          | last_success_at_ms: System.monotonic_time(:millisecond),
            consecutive_failures:
              if(recording_failures == 0, do: 0, else: state.consecutive_failures + 1),
            applied_count: state.applied_count + applied
        }

        if intents == [] do
          empty_polls = state.empty_polls + 1

          {IdleBackoff.idle_delay(state.poll_interval_ms, empty_polls),
           %{next | empty_polls: empty_polls}}
        else
          delay = poll_delay(length(intents), failures, state.page_size, state.poll_interval_ms)
          {delay, %{next | empty_polls: 0}}
        end

      {:retryable, reason} ->
        Telemetry.execute([:lifecycle, :poll], %{}, %{outcome: :failure})
        Logger.warning("sync lifecycle discovery unavailable: #{reason}")
        {state.poll_interval_ms, %{state | consecutive_failures: state.consecutive_failures + 1}}
    end
  end

  defp apply_page(intents) do
    Enum.reduce(intents, {0, 0, 0}, fn {episode, intent_id},
                                       {applied, failures, recording_failures} ->
      case Stateholder.apply_lifecycle_intent(episode, intent_id) do
        {:ok, %{result: result} = decision}
        when result in [:applied, :already_applied, :superseded] ->
          publish_lifecycle_event(episode, decision)
          {applied + 1, failures, recording_failures}

        {:retryable, reason} ->
          Logger.warning(
            "sync lifecycle intent retryable: episode_id=#{episode.episode_id} intent_id=#{intent_id} reason=#{reason}"
          )

          record_lifecycle_failure(
            episode,
            intent_id,
            reason,
            applied,
            failures,
            recording_failures
          )

        {:error, reason} ->
          Logger.error(
            "sync lifecycle intent invalid: episode_id=#{episode.episode_id} intent_id=#{intent_id} reason=#{reason}"
          )

          record_lifecycle_failure(
            episode,
            intent_id,
            reason,
            applied,
            failures,
            recording_failures
          )
      end
    end)
  end

  defp record_lifecycle_failure(episode, intent_id, reason, applied, failures, recording_failures) do
    case Stateholder.record_lifecycle_failure(episode, intent_id, reason) do
      :ok ->
        {applied, failures + 1, recording_failures}

      {:retryable, recording_reason} ->
        Logger.warning(
          "sync lifecycle failure record unavailable: episode_id=#{episode.episode_id} intent_id=#{intent_id} reason=#{recording_reason}"
        )

        {applied, failures + 1, recording_failures + 1}
    end
  end

  defp poll_outcome(0, 0), do: :success
  defp poll_outcome(_failures, 0), do: :intent_failure
  defp poll_outcome(_failures, _recording_failures), do: :failure

  defp publish_lifecycle_event(episode, %{event: event}) when is_map(event),
    do: Coordinator.publish(episode, event)

  defp publish_lifecycle_event(_episode, _decision), do: :ok

  @doc false
  @spec poll_delay(non_neg_integer(), non_neg_integer(), pos_integer(), pos_integer()) ::
          non_neg_integer()
  def poll_delay(intent_count, 0, page_size, _poll_interval_ms)
      when intent_count == page_size,
      do: 0

  def poll_delay(_intent_count, _failure_count, _page_size, poll_interval_ms),
    do: poll_interval_ms
end
