defmodule ChalkSync.Transport.SocketContextTest do
  use ExUnit.Case, async: true

  alias ChalkSync.Transport.SocketContext

  test "a native client's host app and versions reach the socket's evidence" do
    conn =
      Plug.Test.conn(
        :get,
        "/v1/sync?host_app_id=com.chalkmeet.app&app_version=2.4.1&sdk_version=0.9.0-rc.1&participant_devices=1"
      )

    assert %{host_app_id: "com.chalkmeet.app", app_version: "2.4.1", sdk_version: "0.9.0-rc.1"} =
             SocketContext.request(conn)
  end

  test "an older SDK that names nothing keeps the earlier fields" do
    context = SocketContext.request(Plug.Test.conn(:get, "/v1/sync?participant_devices=1"))

    refute Map.has_key?(context, :host_app_id)
    refute Map.has_key?(context, :app_version)
    refute Map.has_key?(context, :sdk_version)
  end

  test "free text, overlong or repeated values never reach the logs" do
    long = String.duplicate("a", 65)

    for query <- [
          "host_app_id=a%20b&app_version=#{long}&sdk_version[]=1",
          "host_app_id=%ZZ",
          "host_app_id=%FF"
        ] do
      context = SocketContext.request(Plug.Test.conn(:get, "/v1/whiteboard?" <> query))
      assert Enum.sort(Map.keys(context)) == [:client_ip, :close_code, :ip_family, :user_agent]
    end
  end

  test "the address family and Cloudflare's entry location name the network path" do
    conn = fn headers ->
      Enum.reduce(headers, Plug.Test.conn(:get, "/v1/sync"), fn {name, value}, conn ->
        Plug.Conn.put_req_header(conn, name, value)
      end)
    end

    assert %{ip_family: "ipv6", edge_location: "AMS"} =
             SocketContext.request(
               conn.([{"cf-connecting-ip", "2001:db8::7"}, {"cf-ray", "9b1f0a2c3d4e5f60-AMS"}])
             )

    direct = SocketContext.request(conn.([{"cf-ray", "anything else"}]))
    assert direct.ip_family == "ipv4"
    refute Map.has_key?(direct, :edge_location)
  end
end
