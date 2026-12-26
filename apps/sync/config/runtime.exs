import Config

environment = System.get_env("CHALK_API_ENV", "local")

screen_annotation_default =
  case System.get_env("CHALK_SCREEN_ANNOTATION_ENABLED", "")
       |> String.trim()
       |> String.downcase() do
    "" -> environment in ["", "local", "dev", "development", "nightly", "staging"]
    "true" -> true
    "false" -> false
    _ -> raise "CHALK_SCREEN_ANNOTATION_ENABLED must be true or false"
  end

config :chalk_sync, screen_annotation_default: screen_annotation_default

presenting_default =
  case System.get_env("CHALK_PRESENTING_ENABLED", "")
       |> String.trim()
       |> String.downcase() do
    "" -> environment in ["", "local", "dev", "development", "nightly", "staging"]
    "true" -> true
    "false" -> false
    _ -> raise "CHALK_PRESENTING_ENABLED must be true or false"
  end

config :chalk_sync, presenting_default: presenting_default

if config_env() != :test do
  if port = System.get_env("CHALK_SYNC_PORT") do
    config :chalk_sync, port: String.to_integer(port)
  end
end

if config_env() != :test do
  # Bounds for connections that arrive through the direct proxy; unset keeps the defaults
  # in ChalkSync.Transport.DirectLimits.
  direct_limits =
    for {key, variable} <- [
          upgrades_per_ip_window: "CHALK_SYNC_DIRECT_UPGRADES_PER_IP_WINDOW",
          max_sockets_per_ip: "CHALK_SYNC_DIRECT_MAX_SOCKETS_PER_IP",
          max_unauthenticated_per_ip: "CHALK_SYNC_DIRECT_MAX_UNAUTHENTICATED_PER_IP",
          max_sockets_per_tenant: "CHALK_SYNC_DIRECT_MAX_SOCKETS_PER_TENANT"
        ],
        value = System.get_env(variable) do
      {key, String.to_integer(value)}
    end

  config :chalk_sync, direct_limits: direct_limits

  # Ceiling on live sockets of every kind on this node; unset keeps the default in
  # ChalkSync.Transport.NodeSockets.
  if value = System.get_env("CHALK_SYNC_MAX_NODE_SOCKETS") do
    config :chalk_sync, max_node_sockets: String.to_integer(value)
  end
end

if config_env() == :prod do
  config :chalk_sync,
    port: String.to_integer(System.get_env("CHALK_SYNC_PORT") || System.get_env("PORT", "4100"))

  # Kernel records name the deployment and its commit, so production rows are not filed as local ones.
  config :chalk_sync, ChalkSync.Obs,
    env: if(environment in ["nightly", "staging", "production"], do: environment, else: "local"),
    release_sha: System.get_env("CHALK_SYNC_SOURCE_COMMIT")

  database_url =
    System.get_env("CHALK_DATABASE_URL") || raise "CHALK_DATABASE_URL must be set in prod"

  local_proof? = System.get_env("CHALK_SYNC_LOCAL_PROOF") == "true"
  local_parity? = System.get_env("CHALK_SYNC_LOCAL_PARITY") == "true"
  local_container? = System.get_env("CHALK_SYNC_LOCAL_CONTAINER") == "true"

  if local_container? and not local_parity? do
    raise "CHALK_SYNC_LOCAL_CONTAINER requires CHALK_SYNC_LOCAL_PARITY"
  end

  if System.get_env("CHALK_API_ENV") == "nightly" do
    if local_proof? or local_parity? do
      raise "nightly cannot use local proof or parity authentication"
    end

    for {key, expected} <- [
          {"CHALK_API_URL", "https://nightly-api.chalkmeet.com"},
          {"CHALK_SYNC_TOKEN_ISSUER", "https://nightly-api.chalkmeet.com"},
          {"CHALK_SYNC_TOKEN_AUDIENCE", "chalk-sync"}
        ] do
      if System.get_env(key) != expected, do: raise("#{key} must select nightly")
    end
  end

  if local_proof? and local_parity? do
    raise "CHALK_SYNC_LOCAL_PROOF and CHALK_SYNC_LOCAL_PARITY cannot both be true"
  end

  if local_proof? and URI.parse(database_url).host not in ["127.0.0.1", "localhost"] do
    raise "CHALK_SYNC_LOCAL_PROOF requires a localhost database"
  end

  parity_database_hosts =
    if local_container?, do: ["postgres"], else: ["127.0.0.1", "localhost", "::1"]

  if local_parity? and URI.parse(database_url).host not in parity_database_hosts do
    raise "CHALK_SYNC_LOCAL_PARITY requires the local dev database"
  end

  if local_parity? and not local_container? and
       System.get_env("CHALK_SYNC_BIND_IP") not in [nil, "127.0.0.1"] do
    raise "CHALK_SYNC_LOCAL_PARITY requires a localhost bind address"
  end

  listen_ip =
    if local_proof? or (local_parity? and not local_container?) do
      {127, 0, 0, 1}
    else
      System.get_env("CHALK_SYNC_BIND_IP", "0.0.0.0")
      |> String.to_charlist()
      |> :inet.parse_address()
      |> case do
        {:ok, address} -> address
        {:error, _reason} -> raise "CHALK_SYNC_BIND_IP must be a numeric IP address"
      end
    end

  database_pool_size =
    System.get_env("CHALK_SYNC_DATABASE_POOL_SIZE", "8")
    |> Integer.parse()
    |> case do
      {value, ""} when value > 0 and value <= 64 -> value
      _ -> raise "CHALK_SYNC_DATABASE_POOL_SIZE must be an integer between 1 and 64"
    end

  config :chalk_sync,
    stateholder: ChalkSync.Stateholder.Postgres,
    database_url: database_url,
    database_pool_size: database_pool_size,
    listen_ip: listen_ip

  verifier =
    if local_proof? do
      ChalkSync.Auth.DevTokenVerifier
    else
      ChalkSync.Auth.JWTTokenVerifier
    end

  token_config =
    if local_proof? do
      []
    else
      issuer =
        System.get_env("CHALK_SYNC_TOKEN_ISSUER") ||
          raise "CHALK_SYNC_TOKEN_ISSUER must be set in prod"

      audience =
        System.get_env("CHALK_SYNC_TOKEN_AUDIENCE") ||
          raise "CHALK_SYNC_TOKEN_AUDIENCE must be set in prod"

      encoded_keys =
        System.get_env("CHALK_SYNC_TOKEN_PUBLIC_KEYS") ||
          raise "CHALK_SYNC_TOKEN_PUBLIC_KEYS must be set in prod"

      public_keys =
        case JSON.decode(encoded_keys) do
          {:ok, keys} when is_map(keys) and map_size(keys) > 0 ->
            Map.new(keys, fn
              {key_id, encoded_key} when is_binary(key_id) and is_binary(encoded_key) ->
                case Base.url_decode64(encoded_key, padding: false) do
                  {:ok, key} when byte_size(key) == 32 -> {key_id, key}
                  _ -> raise "CHALK_SYNC_TOKEN_PUBLIC_KEYS contains an invalid Ed25519 key"
                end

              _ ->
                raise "CHALK_SYNC_TOKEN_PUBLIC_KEYS must map key ids to base64url keys"
            end)

          _ ->
            raise "CHALK_SYNC_TOKEN_PUBLIC_KEYS must be a non-empty JSON object"
        end

      [token_issuer: issuer, token_audience: audience, token_public_keys: public_keys]
    end

  max_wal_lag_bytes =
    System.get_env("CHALK_SYNC_MAX_WAL_LAG_BYTES")
    |> case do
      nil ->
        raise "CHALK_SYNC_MAX_WAL_LAG_BYTES must be set in prod"

      encoded ->
        case Integer.parse(encoded) do
          {value, ""} when value >= 0 -> value
          _ -> raise "CHALK_SYNC_MAX_WAL_LAG_BYTES must be a nonnegative integer"
        end
    end

  provider_bridge =
    [
      base_url: "CHALK_SYNC_PROVIDER_BRIDGE_URL",
      certfile: "CHALK_SYNC_PROVIDER_BRIDGE_CERTFILE",
      keyfile: "CHALK_SYNC_PROVIDER_BRIDGE_KEYFILE",
      cacertfile: "CHALK_SYNC_PROVIDER_BRIDGE_CAFILE"
    ]
    |> Enum.map(fn {key, environment_name} ->
      value =
        System.get_env(environment_name) ||
          raise "#{environment_name} must be set in prod"

      if String.trim(value) == "", do: raise("#{environment_name} must not be empty")
      {key, value}
    end)

  provider_bridge_uri = URI.parse(Keyword.fetch!(provider_bridge, :base_url))

  case provider_bridge_uri do
    %URI{
      scheme: "https",
      host: host,
      userinfo: nil,
      query: nil,
      fragment: nil,
      path: path
    }
    when is_binary(host) and host != "" and path in [nil, "", "/"] ->
      :ok

    _other ->
      raise "CHALK_SYNC_PROVIDER_BRIDGE_URL must be an HTTPS origin without credentials, path, query, or fragment"
  end

  parity_bridge_hosts = if local_container?, do: ["api"], else: ["127.0.0.1", "localhost", "::1"]

  if local_parity? and provider_bridge_uri.host not in parity_bridge_hosts do
    raise "CHALK_SYNC_LOCAL_PARITY requires the local dev provider bridge"
  end

  require_synchronous_standby? =
    case System.get_env("CHALK_SYNC_REQUIRE_SYNCHRONOUS_STANDBY", "true") do
      "true" -> not (local_proof? or local_parity?)
      "false" -> false
      _ -> raise "CHALK_SYNC_REQUIRE_SYNCHRONOUS_STANDBY must be true or false"
    end

  config :chalk_sync,
    enforce_production_boot_checks: true,
    max_synchronous_wal_lag_bytes: max_wal_lag_bytes,
    local_parity: local_parity?,
    provider_bridge: provider_bridge,
    require_production_auth: not local_proof?,
    require_synchronous_standby: require_synchronous_standby?,
    token_verifier: verifier

  config :chalk_sync, token_config
end

if endpoint = System.get_env("CHALK_SYNC_OTLP_ENDPOINT") do
  config :chalk_sync, observability: [enabled: true, runtime_health_interval_ms: 30_000]

  config :opentelemetry,
    span_processor: :batch,
    traces_exporter: :otlp,
    resource: %{service: %{name: "chalk-sync"}}

  config :opentelemetry_exporter,
    otlp_protocol: :http_protobuf,
    otlp_compression: :gzip,
    otlp_endpoint: endpoint

  # Header values are percent-encoded ("Bearer%20token"), and the exporter sends them as they are
  # written. A value that is not valid percent-encoding stays as it is. URI.decode/1 puts the value
  # in its error, so the error must not get out.
  decode_header = fn written ->
    decoded =
      try do
        URI.decode(written)
      rescue
        ArgumentError -> written
      end

    if String.valid?(decoded), do: decoded, else: written
  end

  for {variable, key} <- [
        {"OTEL_EXPORTER_OTLP_HEADERS", :otlp_headers},
        {"OTEL_EXPORTER_OTLP_TRACES_HEADERS", :otlp_traces_headers}
      ],
      setting = System.get_env(variable) do
    headers =
      for pair <- String.split(setting, ","),
          [name, written] <- [String.split(pair, "=", parts: 2)],
          value = written |> String.trim() |> String.trim("\"") |> decode_header.(),
          not String.contains?(value, ["\r", "\n"]) do
        {String.trim(name), value}
      end

    config :opentelemetry_exporter, [{key, headers}]
    # The exporter prefers the variable over this config.
    System.delete_env(variable)
  end
end
