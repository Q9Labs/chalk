defmodule ChalkSync.AgentCards.ResyncBackoffTest do
  use ExUnit.Case, async: true

  alias ChalkSync.Transport.Socket.Agents

  test "a failing snapshot read backs off exponentially to a one-minute cap" do
    shortest = Enum.map(1..8, &Agents.retry_delay(&1, fn _half -> 1 end))
    longest = Enum.map(1..8, &Agents.retry_delay(&1, fn half -> half end))

    assert shortest == [1_001, 2_001, 4_001, 8_001, 16_001, 30_001, 30_001, 30_001]
    assert longest == [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]
  end

  test "sockets of one Episode spread their retries instead of arriving together" do
    delays = for _socket <- 1..200, do: Agents.retry_delay(3)

    assert Enum.all?(delays, &(&1 in 4_001..8_000))
    assert length(Enum.uniq(delays)) > 100
  end
end
