defmodule ChalkSync.Database.IdleBackoff do
  @moduledoc """
  How long a queue consumer waits between safety-net polls while its queue stays empty.
  `ChalkSync.Database.WorkWake` wakes it as soon as work arrives, so these only bound how late it
  notices work that sent no notification.
  """

  @idle_delays_ms [100, 250, 500, 1_000, 2_000]
  @max_idle_delay_ms List.last(@idle_delays_ms)

  @doc "The longest an empty queue waits between safety-net polls."
  def max_idle_delay_ms, do: @max_idle_delay_ms

  @doc """
  How long to wait after `empty_polls` empty polls in a row. With the production 100 ms interval that
  is 100, 250, 500, 1,000 and then 2,000 ms; other intervals scale the same steps, capped at 2,000 ms
  and never shorter than `poll_interval_ms`.
  """
  @spec idle_delay(pos_integer(), pos_integer()) :: pos_integer()
  def idle_delay(poll_interval_ms, empty_polls) when empty_polls >= 1 do
    step = Enum.at(@idle_delays_ms, min(empty_polls, length(@idle_delays_ms)) - 1)
    scaled = div(step * poll_interval_ms, 100)
    max(poll_interval_ms, min(scaled, @max_idle_delay_ms))
  end
end
