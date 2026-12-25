defmodule ChalkSync.Database.Patience do
  @moduledoc """
  Asks a busy database again for somebody who waits for the answer.

  The queue of an Episode's connection turns a request away after about a second, so that it never grows long. That
  passes, and asking again costs less than what the person would do, which is to connect again.

  Only for work that may run twice, because a request can be done although its answer was lost.
  """

  alias ChalkSync.Retry

  @limit_ms 5_000
  @pause_ms 250

  @doc "The pause before the next try, for somebody who tries by themselves."
  @spec pause_ms() :: pos_integer()
  def pause_ms, do: @pause_ms

  @doc "The moment after which a busy database is not asked again."
  @spec until() :: integer()
  def until, do: System.monotonic_time(:millisecond) + @limit_ms

  @doc "The answer to `work`. A database that is still busy at `until` is an answer too."
  @spec run((-> answer), integer()) :: answer when answer: term()
  def run(work, until), do: Retry.run(work, until, @pause_ms, &busy?/1)

  defp busy?({outcome, :dependency_unavailable}) when outcome in [:error, :retryable], do: true
  defp busy?(_answer), do: false
end
