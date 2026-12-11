defmodule ChalkSync.DeviceKindTest do
  use ExUnit.Case, async: true

  alias ChalkSync.Transport.Socket.Frames

  test "the kind wins over the user agent, and no kind falls back to the user agent" do
    iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148"
    assert Frames.device_type("ipad", iphone) == "tablet"
    assert Frames.device_type(nil, iphone) == "phone"
  end
end
