defmodule ChalkSync.Transport.Socket.PresenceRenewal do
  @moduledoc """
  Keeps the Postgres presence lease of a live socket.

  The lease lasts 120 s and the client pings every 20 s. A ping renews the lease only once the last renewal is
  30 s old, so each socket writes every other ping. The seat still outlives the last ping by 100 to 120 s, as when
  every ping renewed, and a failed renewal has three more pings to retry before the lease ends. A renewal the
  database cannot take right now is retried on the same socket a few seconds later. The socket closes only when
  the lease is close to ending, because a reconnect costs the database far more than a retry and a storm of them
  is what turns a slow database into dropped calls.
  """

  require Logger

  alias ChalkSync.Stateholder
  alias ChalkSync.Transport.Socket.Lifecycle

  @renew_after_ms 30_000
  @give_up_after_ms 90_000
  @retry_ms 2_000..5_000

  @doc "Whether a ping at `now_ms` should renew the lease."
  def due?(%{presence_retry_timer: timer}, _now_ms) when is_reference(timer), do: false
  def due?(%{presence_renewed_at_ms: nil}, _now_ms), do: true

  def due?(%{presence_renewed_at_ms: renewed_at}, now_ms),
    do: now_ms - renewed_at >= @renew_after_ms

  def renew(%{identity: identity} = state) do
    state = %{state | presence_retry_timer: nil}

    case Stateholder.renew_presence(identity) do
      :ok -> {:ok, %{state | presence_renewed_at_ms: now_ms()}}
      {:retryable, reason} -> retry_or_close(state, reason)
      _error -> Lifecycle.stop(state, 1012, "service restart", :dependency_unavailable)
    end
  end

  defp retry_or_close(state, reason) do
    since_ms = now_ms() - (state.presence_renewed_at_ms || state.opened_at_ms)

    if since_ms >= @give_up_after_ms do
      Lifecycle.stop(state, 1012, "service restart", :dependency_unavailable)
    else
      Logger.warning("presence renewal retried: reason=#{reason} since_renewal_ms=#{since_ms}")
      timer = Process.send_after(self(), :renew_presence, Enum.random(@retry_ms))
      {:ok, %{state | presence_retry_timer: timer}}
    end
  end

  defp now_ms, do: System.monotonic_time(:millisecond)
end
