defmodule ChalkSync.Operations.EpisodeTurnsTest do
  use ExUnit.Case, async: true

  alias ChalkSync.Operations.EpisodeTurns

  test "the Episodes of a stopping Sync leave one after the other" do
    test = self()
    episodes = for name <- [:first, :second, :third], do: episode(name, test)
    started = System.monotonic_time(:millisecond)
    assert :ok = EpisodeTurns.run(episodes)

    # A turn never comes early, also on a machine that is busy with other things.
    for {name, turn} <- [first: 0, second: 1, third: 2] do
      assert_received {^name, at}
      assert at - started >= turn * 500
    end
  end

  test "an Episode that ended in the meantime, or one that does not leave, holds up nobody" do
    gone = spawn(fn -> :ok end)
    stays = spawn_link(fn -> Process.sleep(:infinity) end)
    assert :ok = EpisodeTurns.run([gone, stays, episode(:third, self())])

    assert_received {:third, _at}
    refute_received {:DOWN, _monitor, :process, _episode, _reason}
  end

  test "with many Episodes the turns move closer together, so all have left within five seconds" do
    assert EpisodeTurns.gap_ms(10) == 500
    assert EpisodeTurns.gap_ms(40) == 125
    assert EpisodeTurns.gap_ms(100) == 50
    for count <- 0..2_000, do: assert(count * EpisodeTurns.gap_ms(count) <= 5_000)
  end

  # Stands where a Coordinator does: it reports when its turn came, and ends as one without sockets does.
  defp episode(name, test) do
    spawn_link(fn ->
      receive do: (:drain -> send(test, {name, System.monotonic_time(:millisecond)}))
    end)
  end
end
