defmodule ChalkSync.WorkWakeCadenceTest do
  # An empty queue is polled less and less often, down to every 2 s, and a wake polls at once. A wake that
  # arrives while a poll is in flight is never lost: the next poll follows the current one immediately.
  use ExUnit.Case, async: false

  alias ChalkSync.Database.IdleBackoff
  alias ChalkSync.ExternalOperationConsumer
  alias ChalkSync.LifecycleConsumer

  defmodule EmptyLifecycleQueue do
    @moduledoc false
    def pending_lifecycle_intents(_limit) do
      send(Application.fetch_env!(:chalk_sync, :work_wake_cadence_test), {:polled, now_ms()})
      {:ok, []}
    end

    defp now_ms, do: System.monotonic_time(:millisecond)
  end

  test "idle delays step from the poll interval up to 2 s" do
    assert Enum.map(1..7, &IdleBackoff.idle_delay(100, &1)) == [
             100,
             250,
             500,
             1_000,
             2_000,
             2_000,
             2_000
           ]

    assert IdleBackoff.idle_delay(10, 1) == 10
    assert IdleBackoff.idle_delay(10, 5) == 200
  end

  describe "an external-operation lane" do
    test "backs off while empty, polls within 50 ms of a wake and snaps back to the poll interval" do
      start_lane(fn _limit -> send_polled() end)

      assert_idle_steps(collect_polls(5_500))

      assert_woken_within_50_ms(ExternalOperationConsumer.Local)
      # The woken poll found nothing, so the lane waits one poll interval, not 2 s.
      assert_receive {:polled, _at}, 200
    end

    test "a wake that arrives mid-poll polls again as soon as that poll ends" do
      test = self()

      start_lane(fn _limit ->
        send(test, {:claiming, self()})

        receive do
          :release -> :ok
        end

        {:ok, []}
      end)

      # Without a wake, an empty poll is followed by one poll interval.
      assert_receive {:claiming, first}, 1_000
      send(first, :release)
      released_at = now_ms()
      assert_receive {:claiming, second}, 1_000
      assert now_ms() - released_at >= 90

      send(ExternalOperationConsumer.Local, :wake)
      send(ExternalOperationConsumer.Local, :wake)
      send(second, :release)
      released_at = now_ms()
      assert_receive {:claiming, third}, 1_000
      assert now_ms() - released_at < 50

      # Both wakes landed in one poll: the next gap is the idle one again.
      send(third, :release)
      refute_receive {:claiming, _worker}, 80
    end

    test "claims nothing more once its Sync stops, not even after a wake" do
      start_lane(fn _limit -> send_polled() end)
      assert_receive {:polled, _at}, 1_000

      lanes = [ExternalOperationConsumer.Local]
      :ok = ExternalOperationConsumer.rest(lanes)
      :ok = ExternalOperationConsumer.await_rested(lanes, now_ms() + 1_000)
      flush_polls()
      send(ExternalOperationConsumer.Local, :wake)
      refute_receive {:polled, _at}, 300
    end
  end

  describe "the lifecycle consumer" do
    setup do
      previous = Application.get_env(:chalk_sync, :stateholder)
      Application.put_env(:chalk_sync, :stateholder, EmptyLifecycleQueue)
      Application.put_env(:chalk_sync, :work_wake_cadence_test, self())

      on_exit(fn ->
        Application.put_env(:chalk_sync, :stateholder, previous)
        Application.delete_env(:chalk_sync, :work_wake_cadence_test)
      end)
    end

    test "backs off while empty and polls within 50 ms of a wake" do
      start_supervised!({LifecycleConsumer, name: LifecycleConsumer})

      assert_idle_steps(collect_polls(5_500))

      assert_woken_within_50_ms(LifecycleConsumer)
    end
  end

  defp start_lane(claim) do
    Application.put_env(:chalk_sync, :work_wake_cadence_test, self())
    on_exit(fn -> Application.delete_env(:chalk_sync, :work_wake_cadence_test) end)

    start_supervised!(
      {ExternalOperationConsumer,
       name: ExternalOperationConsumer.Local,
       lane: :local,
       poll_interval_ms: 100,
       claim_operations: claim}
    )
  end

  defp send_polled do
    send(Application.fetch_env!(:chalk_sync, :work_wake_cadence_test), {:polled, now_ms()})
    {:ok, []}
  end

  defp assert_woken_within_50_ms(consumer) do
    flush_polls()
    woken_at = now_ms()
    send(consumer, :wake)
    assert_receive {:polled, polled_at}, 50
    assert polled_at - woken_at < 50
  end

  defp collect_polls(window_ms) do
    deadline = now_ms() + window_ms

    Stream.repeatedly(fn ->
      receive do
        {:polled, at} -> at
      after
        max(deadline - now_ms(), 0) -> nil
      end
    end)
    |> Enum.take_while(& &1)
  end

  defp flush_polls do
    receive do
      {:polled, _at} -> flush_polls()
    after
      0 -> :ok
    end
  end

  # A timer never fires early, but a loaded machine can fire it late.
  defp assert_idle_steps(polls) do
    gaps = polls |> Enum.chunk_every(2, 1, :discard) |> Enum.map(fn [a, b] -> b - a end)
    steps = [100, 250, 500, 1_000, 2_000]
    assert length(gaps) == length(steps), "gaps #{inspect(gaps)}"

    for {gap, step} <- Enum.zip(gaps, steps),
        do: assert(gap >= step and gap < step + 300, "gaps #{inspect(gaps)}")
  end

  defp now_ms, do: System.monotonic_time(:millisecond)
end
