defmodule ChalkSync.Transport.SocketContext do
  @moduledoc "Bounded request and verified identity fields for socket lifecycle evidence."
  alias ChalkSync.Observability
  alias ChalkSync.Stateholder.Identity

  @doc "The request's fields. The query is decoded here only when the route has not decoded it yet."
  def request(conn) do
    agent = conn |> Plug.Conn.get_req_header("user-agent") |> List.first()

    ip = client_ip(conn)

    %{
      client_ip: ip,
      ip_family: if(String.contains?(ip, ":"), do: "ipv6", else: "ipv4"),
      user_agent: if(agent && String.valid?(agent), do: String.slice(agent, 0, 512)),
      close_code: nil
    }
    |> Map.merge(edge(conn))
    |> Map.merge(client_build(conn))
  end

  @doc "The person's address, read without decoding the query, so a limit on it comes first."
  def client_ip(conn) do
    edge_ip = conn |> Plug.Conn.get_req_header("cf-connecting-ip") |> List.first()

    ip =
      case edge_ip && :inet.parse_address(String.to_charlist(edge_ip)) do
        {:ok, address} -> address
        _unknown -> conn.remote_ip
      end

    ip |> :inet.ntoa() |> to_string()
  end

  # Cloudflare ends the ray ID with the airport code of the location the person's connection entered at. With the address family
  # it tells which network path a socket that went silent was on.
  defp edge(conn) do
    ray = conn |> Plug.Conn.get_req_header("cf-ray") |> List.first()

    case ray && Regex.run(~r/\A[0-9a-f]{1,32}-([A-Z]{3})\z/, ray) do
      [_ray, location] -> %{edge_location: location}
      _unknown -> %{}
    end
  end

  # A native SDK names its host app and versions in the entry query, since its User-Agent is bare
  # CFNetwork or okhttp. Older SDKs send none; a malformed value is dropped, never logged.
  @client_build ~w(host_app_id app_version sdk_version)a
  @client_value ~r/\A[A-Za-z0-9][A-Za-z0-9._+-]{0,63}\z/

  defp client_build(conn) do
    query = Plug.Conn.fetch_query_params(conn).query_params

    for field <- @client_build,
        value = query[Atom.to_string(field)],
        is_binary(value) and value =~ @client_value,
        into: %{},
        do: {field, value}
  rescue
    Plug.Conn.InvalidQueryError -> %{}
  end

  def authenticated(state, %Identity{} = identity) do
    fields =
      Map.merge(state.connection_attributes, %{
        tenant_id: identity.episode.tenant_id,
        episode_id: identity.episode.episode_id,
        participant_id_hash:
          :crypto.hash(:sha256, identity.participant_id) |> Base.encode16(case: :lower)
      })

    observability =
      Observability.phase(state.observability, "sync.websocket.authenticated", fields)

    %{state | observability: observability, connection_attributes: fields}
  end
end
