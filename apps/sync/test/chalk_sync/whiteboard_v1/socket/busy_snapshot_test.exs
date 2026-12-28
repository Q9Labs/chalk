defmodule ChalkSync.WhiteboardV1.SocketBusySnapshotTest do
  # The client asks for its snapshot once. One that failed would leave a board that misses strokes for good.
  use ChalkSync.WhiteboardV1.SocketCase, async: false

  alias ChalkSync.Transport.SocketWhiteboardV1

  @busy {:retryable, :storage_unavailable}

  test "a snapshot that meets a busy database comes later, on the same socket" do
    live = ask(@busy)
    assert_receive :whiteboard_snapshot_next, 1_000
    assert {:ok, live} = SocketWhiteboardV1.handle_info(:whiteboard_snapshot_next, live)

    Process.delete(:whiteboard_snapshot_failure)
    assert_receive :whiteboard_snapshot_next, 1_000

    assert {:push, {:text, page}, %{phase: :recovering}} =
             SocketWhiteboardV1.handle_info(:whiteboard_snapshot_next, live)

    assert %{"type" => "snapshot_page", "request_id" => "snapshot-request-0002"} =
             JSON.decode!(page)
  end

  test "a database that stays busy ends the socket after five seconds, and the client dials again" do
    started = System.monotonic_time(:millisecond)
    assert {:stop, :normal, {1012, _reason}, _state} = @busy |> ask() |> ask_until_over()
    assert (System.monotonic_time(:millisecond) - started) in 5_000..7_000
  end

  test "a snapshot that is refused is an answer at once" do
    live = live_state()
    Process.put(:whiteboard_snapshot_failure, {:error, :permission_denied})
    assert {:push, {:text, refusal}, _state} = receive_frame(request(), live)
    assert %{"type" => "operation_error", "recoverable" => false} = JSON.decode!(refusal)
  end

  defp ask(failure) do
    live = live_state()
    Process.put(:whiteboard_snapshot_failure, failure)
    assert {:ok, live} = receive_frame(request(), live)
    live
  end

  defp ask_until_over(live) do
    assert_receive :whiteboard_snapshot_next, 1_000

    case SocketWhiteboardV1.handle_info(:whiteboard_snapshot_next, live) do
      {:ok, live} -> ask_until_over(live)
      over -> over
    end
  end

  defp live_state, do: %{recovering_state() | phase: :live, snapshot: nil}
  defp request, do: %{"type" => "request_snapshot", "request_id" => "snapshot-request-0002"}
end
