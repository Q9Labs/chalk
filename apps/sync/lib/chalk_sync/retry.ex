defmodule ChalkSync.Retry do
  @moduledoc "Does a piece of work again until its answer will do, or until there is no more time."

  @doc "The answer to `work`: the first one that is not `again?`, or the last one at `until` on the monotonic clock."
  @spec run((-> answer), integer(), pos_integer(), (answer -> boolean())) :: answer
        when answer: term()
  def run(work, until, pause_ms, again?) do
    answer = work.()

    if again?.(answer) and System.monotonic_time(:millisecond) < until do
      Process.sleep(pause_ms)
      run(work, until, pause_ms, again?)
    else
      answer
    end
  end
end
