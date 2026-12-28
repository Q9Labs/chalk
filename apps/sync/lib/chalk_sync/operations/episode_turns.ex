defmodule ChalkSync.Operations.EpisodeTurns do
  @moduledoc """
  Lets the Episodes of a stopping Sync leave one after the other.

  Everybody who loses the socket dials the Sync that takes over at once, and each return costs it real work. When all
  Episodes leave in the same instant, everybody waits for everybody else. In turns, each finds a free Sync.

  An Episode works as usual until its turn. Then its sockets close together, those of its board too. A command whose answer
  finds no socket any more still runs, and the client sends it again to the next Sync, which knows it by its ID.
  An Episode somebody has joined at the next Sync does not wait for its turn (see `ChalkSync.Operations.Handover`).

  This happens only when Sync is asked to stop. One that is killed takes everybody with it at once.
  """

  alias ChalkSync.Episodes.Coordinator

  # Long enough that one Episode of three people is back before the next one leaves, on a machine with two CPUs.
  @longest_gap_ms 500
  @spread_ms 5_000

  @doc "Returns when all Episodes have left, at the latest one gap after the last turn."
  @spec run([pid()]) :: :ok
  def run(episodes \\ Coordinator.running()) do
    gap = gap_ms(length(episodes))
    latest = System.monotonic_time(:millisecond) + length(episodes) * gap

    leaving =
      for {episode, turn} <- Enum.with_index(episodes) do
        Coordinator.drain(episode, turn * gap)
        Process.monitor(episode)
      end

    Enum.each(leaving, &await_gone(&1, latest))
  end

  @doc """
  The time between two turns. The more Episodes there are, the closer together the turns, so that all of them have left
  within the spread. The container's stop limit in the Quadlet leaves ten seconds more than that for the rest of the stop.
  """
  @spec gap_ms(non_neg_integer()) :: non_neg_integer()
  def gap_ms(episodes), do: min(@longest_gap_ms, div(@spread_ms, max(episodes, 1)))

  defp await_gone(monitor, latest) do
    receive do
      {:DOWN, ^monitor, :process, _episode, _reason} -> :ok
    after
      max(latest - System.monotonic_time(:millisecond), 0) ->
        Process.demonitor(monitor, [:flush])
        :ok
    end
  end
end
