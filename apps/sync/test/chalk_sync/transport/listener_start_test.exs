defmodule ChalkSync.Transport.ListenerStartTest do
  use ExUnit.Case, async: false

  alias ChalkSync.Operations
  alias ChalkSync.Transport.ListenerStart

  setup do
    Operations.hold_for_boot_check()
    on_exit(&Operations.boot_check_passed/0)
  end

  test "the listener waits until this Sync takes sockets" do
    waiting = Task.async(&ListenerStart.wait/0)
    assert Task.yield(waiting, 200) == nil
    Operations.boot_check_passed()
    assert Task.await(waiting, 1_000) == :ignore
    assert ListenerStart.wait() == :ignore
  end

  test "a Sync that never gets there listens after the limit" do
    assert ListenerStart.wait(timeout_ms: 60) == :ignore
  end
end
