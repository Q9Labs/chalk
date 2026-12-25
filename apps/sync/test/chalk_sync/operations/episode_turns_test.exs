defmodule ChalkSync.Operations.EpisodeTurnsTest do
  use ExUnit.Case, async: true

  alias ChalkSync.Operations.EpisodeTurns

  test "the Episodes of a stopping Sync leave one after the other" do
    test = self()
    episodes = for name <- [:first, :second, :third], do: episode(name, test)
    assert :ok = EpisodeTurns.run(episodes)

    left = for name <- [:first, :second, :third], do: assert_receive({^name, _at}) |> elem(1)
    for [one, next] <- Enum.chunk_every(left, 2, 1, :discard), do: assert(next - one >= 240)
  end

  test "an Episode that ended in the meantime does not hold up the others" do
    gone = spawn(fn -> :ok end)
    assert :ok = EpisodeTurns.run([gone, episode(:second, self())])
    assert_receive {:second, _at}
  end

  test "with many Episodes the turns move closer together, so all have left within five seconds" do
    assert EpisodeTurns.gap_ms(10) == 250
    assert EpisodeTurns.gap_ms(40) == 125
    assert EpisodeTurns.gap_ms(100) == 50
    for count <- 0..2_000, do: assert(count * EpisodeTurns.gap_ms(count) <= 5_000)
  end

  # Stands where a Coordinator does and reports when it was told to let its sockets go.
  defp episode(name, test) do
    spawn_link(fn ->
      receive do: ({:"$gen_cast", :drain} ->
                     send(test, {name, System.monotonic_time(:millisecond)}))
    end)
  end
end
