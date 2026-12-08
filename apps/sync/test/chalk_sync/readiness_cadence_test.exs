defmodule ChalkSync.ReadinessCadenceTest do
  use ExUnit.Case, async: true

  alias ChalkSync.Operations.Readiness

  @fast_ms 20
  @ready_ms 400

  setup do
    {:ok, outcome} = Agent.start_link(fn -> {:ok, %{}} end)
    test = self()

    probe = fn ->
      result = Agent.get(outcome, & &1)
      send(test, {:probed, System.monotonic_time(:millisecond), result})
      result
    end

    readiness =
      start_supervised!(
        {Readiness,
         name: nil,
         probe_fun: probe,
         interval_ms: @fast_ms,
         ready_interval_ms: @ready_ms,
         success_span_ms: 0}
      )

    %{outcome: outcome, readiness: readiness}
  end

  test "a ready node probes slowly and confirms a failure quickly", %{
    outcome: outcome,
    readiness: readiness
  } do
    # Three fast successes make the node ready. A probe reports to this test before Readiness sees its result,
    # so each state assertion waits for the probe after the one that changed it.
    for _ <- 1..3, do: assert_receive({:probed, _at, {:ok, _}}, 1_000)
    assert_receive {:probed, ready_at, {:ok, _}}, 1_000
    assert status(readiness) == :ready

    # While ready and healthy, the next probe waits the ready interval.
    assert_receive {:probed, next_at, {:ok, _}}, 1_000
    assert next_at - ready_at >= @ready_ms - 50

    # One failure keeps the node ready but switches to the fast cadence, so the confirming failure follows
    # within one fast interval and the node turns unready.
    Agent.update(outcome, fn _ -> {:error, :database_unavailable} end)
    assert_receive {:probed, first_failure_at, {:error, _}}, 1_000
    assert_receive {:probed, second_failure_at, {:error, _}}, 1_000
    assert second_failure_at - first_failure_at < @ready_ms / 2

    # An unready node keeps probing every fast interval so recovery is not delayed.
    assert_receive {:probed, unready_at, {:error, _}}, 1_000
    assert status(readiness) == :unready
    assert unready_at - second_failure_at < @ready_ms / 2
  end

  # The HTTP view also depends on the node accepting connections; this test is about the probe state alone.
  defp status(readiness), do: :sys.get_state(readiness).status
end
