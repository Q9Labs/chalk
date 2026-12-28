defmodule ChalkSync.Retention.SchedulerTest do
  use ExUnit.Case, async: true

  alias ChalkSync.Retention.CleanupWorker.Result
  alias ChalkSync.Retention.Scheduler

  test "a batch that cleaned anything is followed at once, and an empty one waits the idle interval" do
    test = self()

    {:ok, batches} =
      Agent.start_link(fn ->
        [%Result{episodes: 4}, %Result{agent_episodes: 1}, %Result{lag_ms: 5_000}]
      end)

    scheduler =
      start_supervised!(
        {Scheduler,
         name: nil,
         interval_ms: 1,
         idle_interval_ms: 60_000,
         cleanup_fun: fn _held ->
           batch = Agent.get_and_update(batches, fn [next | rest] -> {next, rest} end)
           send(test, {:ran, batch})
           {:ok, batch}
         end}
      )

    assert_receive {:ran, %Result{episodes: 4}}, 1_000
    assert_receive {:ran, %Result{agent_episodes: 1}}, 1_000
    assert_receive {:ran, %Result{episodes: 0, agent_episodes: 0}}, 1_000
    refute_receive {:ran, _batch}, 200

    assert %{status: "ok", cleaned_episodes: 4, lag_ms: 5_000} = Scheduler.health(scheduler)
  end
end
