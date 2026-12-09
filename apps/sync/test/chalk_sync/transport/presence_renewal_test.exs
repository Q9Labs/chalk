defmodule ChalkSync.Transport.PresenceRenewalTest do
  # A live socket renews its 120 s Postgres presence lease from the 20 s heartbeat. Renewing on every ping doubled
  # the steady write load on the Episode shards, and closing the socket with 1012 on one failed renewal turned a
  # slow database into a reconnect storm that hit it harder.
  use ExUnit.Case, async: false

  alias ChalkSync.ProtocolV1
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.Stateholder.Identity
  alias ChalkSync.Transport.Socket.Lifecycle
  alias ChalkSync.Transport.Socket.State
  alias ChalkSync.Transport.SocketV1

  defmodule ScriptedStateholder do
    @moduledoc false
    def renew_presence(_identity) do
      case Process.get(:renewals, []) do
        [result | rest] ->
          Process.put(:renewals, rest)
          result

        [] ->
          :ok
      end
    end
  end

  setup do
    previous = Application.get_env(:chalk_sync, :stateholder)
    Application.put_env(:chalk_sync, :stateholder, ScriptedStateholder)
    on_exit(fn -> Application.put_env(:chalk_sync, :stateholder, previous) end)
    :ok
  end

  # Every other ping renews, so the seat still outlives the last ping by at least 100 s.
  test "a ping renews the lease only once the last renewal is 30 s old" do
    {:push, _pong, _state} = Lifecycle.ping(live(renewed_ago_ms: 20_000), ProtocolV1.pong())
    refute_received :renew_presence

    {:push, _pong, _state} = Lifecycle.ping(live(renewed_ago_ms: 29_000), ProtocolV1.pong())
    refute_received :renew_presence

    {:push, _pong, _state} = Lifecycle.ping(live(renewed_ago_ms: 40_000), ProtocolV1.pong())
    assert_received :renew_presence

    # A socket that has not renewed yet renews on its first ping.
    {:push, _pong, _state} = Lifecycle.ping(live(renewed_ago_ms: nil), ProtocolV1.pong())
    assert_received :renew_presence
  end

  test "a renewal the database cannot take is retried on the open socket" do
    Process.put(:renewals, [{:retryable, :dependency_unavailable}, :ok])
    state = live(renewed_ago_ms: 60_000)

    assert {:ok, retrying} = SocketV1.handle_info(:renew_presence, state)
    assert is_reference(retrying.presence_retry_timer)

    # While the retry is pending a ping adds no second renewal.
    {:push, _pong, retrying} = Lifecycle.ping(retrying, ProtocolV1.pong())
    refute_received :renew_presence

    assert_receive :renew_presence, 6_000
    assert {:ok, renewed} = SocketV1.handle_info(:renew_presence, retrying)
    assert renewed.presence_retry_timer == nil
    assert System.monotonic_time(:millisecond) - renewed.presence_renewed_at_ms < 1_000
  end

  test "the socket closes with 1012 only once renewal has failed for 90 s" do
    Process.put(:renewals, [{:retryable, :dependency_unavailable}])

    assert {:stop, :normal, {1012, "service restart"}, _state} =
             SocketV1.handle_info(:renew_presence, live(renewed_ago_ms: 91_000))
  end

  test "a renewal the database refuses still closes the socket" do
    Process.put(:renewals, [{:error, :participant_removed}])

    assert {:stop, :normal, {1012, "service restart"}, _state} =
             SocketV1.handle_info(:renew_presence, live(renewed_ago_ms: 60_000))
  end

  defp live(renewed_ago_ms: renewed_ago_ms) do
    now = System.monotonic_time(:millisecond)

    %{}
    |> State.awaiting_hello(false)
    |> Map.merge(%{
      phase: :live,
      identity: identity(),
      opened_at_ms: now - 100_000,
      presence_renewed_at_ms: renewed_ago_ms && now - renewed_ago_ms,
      presence_retry_timer: nil
    })
  end

  defp identity do
    %Identity{
      episode: %EpisodeKey{tenant_id: "t", space_id: "s", episode_id: "e"},
      participant_id: "p",
      participant_generation: 1
    }
  end
end
