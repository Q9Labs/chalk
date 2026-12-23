defmodule ChalkSync.Transport.Router do
  @moduledoc "HTTP surface. Operational routes stay unversioned; the sync WebSocket lives\nunder the `/v1/sync` boundary. Whiteboard collaboration uses the independent\n`/v1/whiteboard` WebSocket.\n"
  use Plug.Router
  plug(:match)
  plug(:dispatch)
  alias ChalkSync.DeviceKind
  alias ChalkSync.Operations
  alias ChalkSync.Operations.Metrics
  alias ChalkSync.Operations.Readiness
  alias ChalkSync.Transport.DirectLimits
  alias ChalkSync.Transport.NodeSockets
  alias ChalkSync.Transport.SocketContext

  # Longer than the 80 to 100 second heartbeat tolerance, so the idle timer never races a throttled
  # background tab (see README, Lifecycle).
  @idle_timeout_ms 120_000

  get("/healthz") do
    conn
    |> put_resp_content_type("application/json")
    |> send_resp(200, JSON.encode!(%{"status" => "ok"}))
  end

  get("/readyz") do
    health = Readiness.health()

    status =
      if Readiness.ready?() do
        200
      else
        503
      end

    send_json(conn, status, Map.merge(health, socket_counts(conn)))
  end

  get("/metrics") do
    send_json(conn, 200, Metrics.snapshot())
  end

  get("/v1/sync") do
    cond do
      refused = refuse_socket(conn) -> refused
      WebSockAdapter.UpgradeValidation.validate_upgrade(conn) != :ok -> send_upgrade_error(conn)
      true -> upgrade_sync(conn)
    end
  end

  get("/v1/screen-annotation/helper") do
    cond do
      refused = refuse_socket(conn) -> refused
      WebSockAdapter.UpgradeValidation.validate_upgrade(conn) != :ok -> send_upgrade_error(conn)
      true -> upgrade_annotation_helper(conn)
    end
  end

  get("/v1/whiteboard") do
    if refused = refuse_socket(conn) do
      refused
    else
      observability = ChalkSync.Observability.context(conn.req_headers)

      conn
      |> WebSockAdapter.upgrade(
        ChalkSync.Transport.SocketWhiteboardV1,
        %{
          observability: observability,
          connection_attributes: SocketContext.request(conn)
        },
        timeout: @idle_timeout_ms
      )
      |> halt()
    end
  end

  match(_) do
    not_found(conn)
  end

  # A draining or full node refuses a new socket before the upgrade, and the client backs off and
  # retries.
  defp refuse_socket(conn) do
    cond do
      not Operations.accepting_connections?() ->
        refuse_upgrade(conn, 503, "server_draining")

      NodeSockets.admit() != :ok ->
        conn |> put_resp_header("retry-after", "10") |> refuse_upgrade(503, "server_full")

      true ->
        nil
    end
  end

  defp not_found(conn) do
    send_json(conn, 404, %{"error" => "not_found"})
  end

  defp upgrade_annotation_helper(conn) do
    ip = SocketContext.client_ip(conn)

    case DirectLimits.admit_upgrade(ip) do
      :ok ->
        conn
        |> WebSockAdapter.upgrade(
          ChalkSync.Transport.SocketAnnotationHelper,
          [observability: ChalkSync.Observability.context(conn.req_headers), client_ip: ip],
          timeout: 65_000,
          max_frame_size: 16_384
        )
        |> halt()

      {:error, denial} ->
        send_direct_denied(conn, denial)
    end
  end

  defp upgrade_sync(conn) do
    case admit_direct(conn, SocketContext.client_ip(conn)) do
      {:ok, direct} ->
        observability = ChalkSync.Observability.context(conn.req_headers)
        conn = fetch_query_params(conn)
        connection_attributes = SocketContext.request(conn)
        # Previous Sync ignores this query; hello itself must stay unchanged for it.
        entry_confirmation = conn.query_params["entry_confirmation"] == "1"

        conn
        |> WebSockAdapter.upgrade(
          ChalkSync.Transport.SocketV1,
          %{
            observability: observability,
            entry_confirmation: entry_confirmation,
            participant_devices: conn.query_params["participant_devices"] == "1",
            participant_device_kinds: conn.query_params["participant_device_kinds"] == "1",
            device_kind: DeviceKind.parse(conn.query_params["device_kind"]),
            participant_device_admissions:
              conn.query_params["participant_device_admissions"] in ["1", "2"],
            media_off_reason: conn.query_params["media_off_reason"] == "1",
            participant_details: conn.query_params["participant_details"] == "1",
            screen_annotation: conn.query_params["screen_annotation"] == "1",
            screen_annotation_burn_in:
              conn.query_params["screen_annotation"] == "1" and
                conn.query_params["screen_annotation_burn_in"] == "1",
            presenting: conn.query_params["presenting"] == "1",
            agents: conn.query_params["agents"] == "1",
            document_annotation:
              Enum.all?(
                ["document_annotation", "screen_annotation", "presenting"],
                &(conn.query_params[&1] == "1")
              ),
            connection_quality: conn.query_params["connection_quality"] == "1",
            app_state: conn.query_params["app_state"] == "1",
            participant_self_identity: conn.query_params["participant_device_admissions"] == "2",
            entry_generation: entry_generation(conn.query_params["entry_generation"]),
            connection_attributes: with_ingress(connection_attributes, direct),
            direct: direct
          },
          [timeout: @idle_timeout_ms] ++ direct_upgrade_options(direct)
        )
        |> halt()

      {:error, denial} ->
        send_direct_denied(conn, denial)
    end
  end

  # Only requests marked by the node's direct proxy are bounded; Tunnel traffic is untouched.
  defp admit_direct(conn, client_ip) do
    if DirectLimits.direct?(conn) do
      with :ok <- DirectLimits.admit_upgrade(client_ip), do: {:ok, %{ip: client_ip}}
    else
      {:ok, nil}
    end
  end

  defp with_ingress(attributes, nil), do: attributes
  defp with_ingress(attributes, %{}), do: Map.put(attributes, :ingress, "direct")

  defp direct_upgrade_options(nil), do: []
  defp direct_upgrade_options(%{}), do: [max_frame_size: DirectLimits.max_frame_bytes()]

  defp send_direct_denied(conn, :overloaded), do: refuse_upgrade(conn, 503, "direct_overloaded")

  defp send_direct_denied(conn, _denial) do
    conn |> put_resp_header("retry-after", "10") |> refuse_upgrade(429, "rate_limited")
  end

  # TRIPWIRE(owner=sync, by=2027-02-13): a connect without entry_generation is a pre-entry-generation
  # client. Delete this clause and the :legacy generation (Stateholder, Socket.State, JoinSeats.Admit)
  # once those connects are gone.
  defp entry_generation(nil), do: :legacy
  defp entry_generation("new"), do: :new

  defp entry_generation(value) when is_binary(value) do
    case Integer.parse(value) do
      {generation, ""} when generation > 0 and generation <= 9_007_199_254_740_991 -> generation
      _ -> :invalid
    end
  end

  defp entry_generation(_value), do: :invalid

  defp send_upgrade_error(conn) do
    {status, error} =
      if upgrade_requested?(conn) do
        {400, "invalid_upgrade"}
      else
        {426, "upgrade_required"}
      end

    conn |> maybe_put_upgrade_header(status) |> refuse_upgrade(status, error)
  end

  # Every refused WebSocket upgrade leaves one row, so a client's failed dial that left no row
  # never reached Sync's router.
  defp refuse_upgrade(conn, status, error) do
    context =
      conn.req_headers
      |> ChalkSync.Observability.context()
      |> ChalkSync.Observability.root("sync.http.upgrade_rejected", %{
        protocol: "websocket",
        route: conn.request_path,
        ingress: if(DirectLimits.direct?(conn), do: "direct", else: "tunnel"),
        status: status,
        error: error
      })

    conn
    |> maybe_put_context_headers(context)
    |> send_json(status, %{"error" => error})
  end

  defp upgrade_requested?(conn) do
    conn |> get_req_header("connection") |> Enum.any?(&connection_upgrade?/1)
  end

  defp connection_upgrade?(value) do
    value
    |> String.split(",")
    |> Enum.any?(fn token -> String.downcase(String.trim(token), :ascii) == "upgrade" end)
  end

  defp maybe_put_context_headers(conn, context) do
    context
    |> ChalkSync.Observability.frame_fields()
    |> Enum.reduce(conn, fn
      {"journey_id", value}, conn when is_binary(value) ->
        put_resp_header(conn, "x-chalk-journey-id", value)

      {key, value}, conn when key in ["traceparent", "tracestate"] and is_binary(value) ->
        put_resp_header(conn, key, value)

      _entry, conn ->
        conn
    end)
  end

  defp maybe_put_upgrade_header(conn, 426) do
    put_resp_header(conn, "upgrade", "websocket")
  end

  defp maybe_put_upgrade_header(conn, _status) do
    conn
  end

  # A deploy asks on the host's own port, and waits until everyone is back before it moves them again. The tunnel and
  # the direct proxy both name the client, so the public never sees how many people are connected.
  defp socket_counts(conn) do
    if get_req_header(conn, "cf-connecting-ip") == [] do
      %{open_sockets: NodeSockets.count(), newest_socket_age_ms: NodeSockets.newest_age_ms()}
    else
      %{}
    end
  end

  defp send_json(conn, status, body) do
    conn |> put_resp_content_type("application/json") |> send_resp(status, JSON.encode!(body))
  end
end
