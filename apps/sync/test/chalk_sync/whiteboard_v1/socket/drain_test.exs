defmodule ChalkSync.WhiteboardV1.SocketDrainTest do
  use ChalkSync.WhiteboardV1.SocketCase, async: false

  alias ChalkSync.Episodes.Coordinator
  alias ChalkSync.Transport.SocketWhiteboardV1
  alias ChalkSync.UUID
  alias ChalkSync.WhiteboardV1.Fanout

  test "the boards of an Episode close with its other sockets, and the boards of other Episodes stay" do
    state = live_access_state()
    identity = state.identity
    other = %{identity | episode: %{identity.episode | episode_id: UUID.generate()}}

    {:ok, leaving} = Coordinator.subscribe(identity, %{revision: 0, digest: <<0::256>>})
    :ok = Fanout.subscribe(other.episode)
    :ok = Coordinator.drain(leaving)
    assert_receive {:sync_server_drained, ^leaving}
    refute_receive :whiteboard_server_draining, 50

    {:ok, leaving} = Coordinator.subscribe(other, %{revision: 0, digest: <<0::256>>})
    :ok = Coordinator.drain(leaving)
    assert_receive :whiteboard_server_draining

    assert {:stop, :normal, {1012, "server draining"}, _state} =
             SocketWhiteboardV1.handle_info(:whiteboard_server_draining, state)
  end
end
