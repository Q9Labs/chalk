defmodule ChalkSync.Transport.OutboundQueueWeakLinkTest do
  # On 9-10 Dec three Android Chrome sessions on 3G and several high-latency iOS sessions were closed with 1012
  # (age_limit): their acknowledgements took longer than 5 s, and the late acknowledgement itself tripped the age
  # check before it could release the frames it acknowledged.
  use ExUnit.Case, async: true

  alias ChalkSync.Transport.OutboundQueue
  alias ChalkSync.Transport.Socket.State
  alias ChalkSync.Transport.SocketV1

  setup do
    clock = :counters.new(1, [])
    queue = OutboundQueue.new(clock: fn -> :counters.get(clock, 1) end)
    %{queue: queue, advance: fn ms -> :counters.add(clock, 1, ms) end}
  end

  test "a frame acknowledged 10 s after it was queued keeps the socket", %{
    queue: queue,
    advance: advance
  } do
    :ok = OutboundQueue.push(queue, "frame", revision: 1, state_digest: "digest-1")
    {:ok, _entry} = OutboundQueue.pop(queue)
    advance.(10_000)

    assert {:ok, %{queued_events: 0}} = OutboundQueue.ack(queue, 1, "digest-1")
  end

  test "an acknowledgement that arrives after the age bound still releases its frames first",
       %{queue: queue, advance: advance} do
    :ok = OutboundQueue.push(queue, "frame", revision: 1, state_digest: "digest-1")
    {:ok, _entry} = OutboundQueue.pop(queue)
    advance.(20_000)

    assert {:ok, %{queued_events: 0}} = OutboundQueue.ack(queue, 1, "digest-1")
    assert :ok = OutboundQueue.push(queue, "next", revision: 2, state_digest: "digest-2")
  end

  test "a late acknowledgement that leaves an older frame waiting still overflows", %{
    queue: queue,
    advance: advance
  } do
    :ok = OutboundQueue.push(queue, "first", revision: 1, state_digest: "digest-1")
    :ok = OutboundQueue.push(queue, "second", revision: 2, state_digest: "digest-2")
    {:ok, _first} = OutboundQueue.pop(queue)
    {:ok, _second} = OutboundQueue.pop(queue)
    advance.(15_000)

    assert {:error, {:overflow, :age_limit}} = OutboundQueue.ack(queue, 1, "digest-1")
  end

  test "a client that never acknowledges is still bounded", %{queue: queue, advance: advance} do
    :ok = OutboundQueue.push(queue, "frame", revision: 1, state_digest: "digest-1")
    {:ok, _entry} = OutboundQueue.pop(queue)
    advance.(15_000)

    assert {:error, {:overflow, :age_limit}} = OutboundQueue.push(queue, "next", revision: 2)
  end

  test "the 1012 close names the bound the queue hit" do
    state = %{} |> State.awaiting_hello(false) |> Map.put(:phase, :live)

    assert {:stop, :normal, {1012, "delivery recovery required"}, closed} =
             SocketV1.handle_info({:sync_outbound_overflow, :age_limit, 7}, state)

    assert closed.terminal == %{close_code: 1012, reason: :delivery_failure, overflow: :age_limit}
  end

  test "a hello has 15 s to arrive" do
    state = State.awaiting_hello(%{}, false)
    remaining = Process.read_timer(state.hello_timer)
    Process.cancel_timer(state.hello_timer)

    assert remaining > 14_000 and remaining <= 15_000
  end
end
