defmodule ChalkSync.Transport.UpgradeRefusalTest do
  # A client's Sync dial that fails with close code 1006 says nothing about why. Sync must leave
  # one row for every upgrade its router refuses, so a dial with no row never reached the router.
  use ExUnit.Case, async: false

  import Plug.Conn, only: [put_req_header: 3]
  import Plug.Test

  alias ChalkSync.Transport.Router

  @serving_key {ChalkSync.Operations, :serving}
  @handler "upgrade-refusal-test"

  setup do
    test = self()

    :ok =
      :telemetry.attach(
        @handler,
        [:chalk_sync, :observability, :event],
        fn _event, _measurements, metadata, _config -> send(test, {:observed, metadata}) end,
        nil
      )

    serving = :persistent_term.get(@serving_key, :unset)

    on_exit(fn ->
      :telemetry.detach(@handler)

      if serving == :unset,
        do: :persistent_term.erase(@serving_key),
        else: :persistent_term.put(@serving_key, serving)
    end)
  end

  test "a draining Sync refuses the upgrade and records why" do
    :persistent_term.put(@serving_key, false)

    conn =
      :get
      |> conn("/v1/sync")
      |> put_req_header("connection", "Upgrade")
      |> put_req_header("upgrade", "websocket")
      |> Router.call(Router.init([]))

    assert conn.status == 503
    assert JSON.decode!(conn.resp_body) == %{"error" => "server_draining"}
    assert_receive {:observed, %{event: "sync.http.upgrade_rejected", attributes: attributes}}

    assert attributes == %{
             protocol: "websocket",
             route: "/v1/sync",
             ingress: "tunnel",
             status: 503,
             error: "server_draining"
           }
  end

  test "an invalid upgrade is refused with the same row" do
    conn =
      :get
      |> conn("/v1/sync")
      |> put_req_header("connection", "Upgrade")
      |> Router.call(Router.init([]))

    assert conn.status == 400
    assert_receive {:observed, %{event: "sync.http.upgrade_rejected", attributes: attributes}}
    assert %{status: 400, error: "invalid_upgrade", route: "/v1/sync"} = attributes
  end
end
