defmodule ChalkSync.WhiteboardV1.SocketSceneFullTest do
  use ChalkSync.WhiteboardV1.SocketCase, async: false

  alias ChalkSync.Transport.SocketWhiteboardV1.Failure

  test "a full board is refused for good with a message that names the limit" do
    assert {:push, {:text, encoded}, _state} =
             Failure.operation_failure(
               "whiteboard-update-0001",
               :submit_update,
               {:error, :scene_full},
               live_access_state()
             )

    # Every client already treats invalid_payload as final, so no client needs a new code.
    assert %{
             "type" => "operation_error",
             "operation" => "submit_update",
             "code" => "invalid_payload",
             "recoverable" => false,
             "message" => "This whiteboard is full" <> _rest
           } = JSON.decode!(encoded)
  end
end
