defmodule ChalkSync.Database do
  @moduledoc "Bounded Postgrex connection set for authoritative sync transactions."

  use Supervisor

  require Logger

  alias ChalkSync.Stateholder.EpisodeKey

  @registry __MODULE__.Registry
  @default_pool_size 8
  @beside_pool 5
  @purposes [:background, :retention, :notices]

  @spec start_link(keyword()) :: Supervisor.on_start()
  def start_link(options) do
    Supervisor.start_link(__MODULE__, options, name: __MODULE__)
  end

  @spec connection(EpisodeKey.t(), non_neg_integer()) :: GenServer.server()
  def connection(%EpisodeKey{} = episode, offset \\ 0) do
    case Application.get_env(:chalk_sync, :database_connections) do
      selector when is_function(selector, 2) ->
        selector.(episode, offset)

      connections when is_list(connections) and connections != [] ->
        Enum.at(connections, index(episode, length(connections), offset))

      _ ->
        pool_size = Application.get_env(:chalk_sync, :database_pool_size, @default_pool_size)
        via(index(episode, pool_size, offset))
    end
  end

  @doc """
  Runs database work and answers `unavailable` when it raises or exits, so a lost connection
  becomes a result the caller handles instead of a crash in the calling process.
  """
  @spec guard((-> result), unavailable) :: result | unavailable
        when result: term(), unavailable: term()
  def guard(fun, unavailable) do
    fun.()
  rescue
    exception ->
      Logger.warning("database work failed: #{inspect(exception.__struct__)}")
      unavailable
  catch
    :exit, reason ->
      Logger.warning("database work exited: #{inspect(reason, limit: 5)}")
      unavailable
  end

  @doc """
  Runs a short read that Postgres cancels after `statement_timeout_ms`, under a client timeout well past it. A
  slow read then fails as a cancelled statement on a connection that stays up; a client timeout instead makes
  DBConnection disconnect the connection it borrowed.
  """
  @spec bounded_read(GenServer.server(), String.t(), list(), pos_integer()) ::
          {:ok, Postgrex.Result.t()} | {:error, term()}
  def bounded_read(connection, sql, params, statement_timeout_ms \\ 500) do
    Postgrex.transaction(
      connection,
      fn transaction ->
        Postgrex.query!(transaction, "select set_config('statement_timeout', $1, true)", [
          "#{statement_timeout_ms}ms"
        ])

        case Postgrex.query(transaction, sql, params) do
          {:ok, result} -> result
          {:error, error} -> Postgrex.rollback(transaction, error)
        end
      end,
      timeout: 2_000
    )
  end

  @projection_read_ms 2_000

  @doc """
  Reads a drawing or the Stage for the process that holds a person's WebSocket, in one try of at most two seconds.
  A shorter limit fails reads that only wait their turn, and `bounded_read` needs three times the round trips, too
  many for a read each person repeats every second.

  The read runs in a process of its own that is killed at the limit. DBConnection skips a waiting process that is
  gone, but hands the connection to one that waited too long and then closes it. With the limit in the query, every
  person who had waited through a stall cost the class one more reconnect.
  """
  @spec projection_read(DBConnection.conn(), iodata(), list()) ::
          {:ok, Postgrex.Result.t()} | {:error, term()}
  def projection_read(%DBConnection{} = transaction, sql, params),
    do: Postgrex.query(transaction, sql, params)

  def projection_read(connection, sql, params) do
    read =
      Task.Supervisor.async_nolink(ChalkSync.CommandTaskSupervisor, fn ->
        Postgrex.query(connection, sql, params, timeout: :infinity, checkout_retries: 0)
      end)

    case Task.yield(read, @projection_read_ms) || Task.shutdown(read, :brutal_kill) do
      {:ok, result} -> result
      {:exit, reason} -> {:error, reason}
      nil -> {:error, :timeout}
    end
  end

  @doc """
  A connection for work that belongs to no Episode. Each purpose has its own connection beside the Episode
  shards, so a poll or a long retention sweep never queues ahead of a live call or times out its connection.
  `:notices` carries what is short and may be lost: cursors for the other Syncs and the readiness questions.

  Production's database has 47 connections for everything, and a deploy runs two Syncs and two APIs side by side. With
  the presence session and `ChalkSync.Database.Listener` a Sync opens #{@beside_pool} beside its pool. The label in
  `chalk-sync.container.in` tells the deploy controller so, and `database_outage_boot_test.exs` compares it with a Sync that runs.
  """
  @spec connection_for(:background | :retention | :notices) :: GenServer.server()
  def connection_for(purpose) when purpose in @purposes do
    case Application.get_env(:chalk_sync, :database_connections) do
      nil ->
        via(purpose)

      _test_connections ->
        name = Atom.to_string(purpose)
        connection(%EpisodeKey{tenant_id: name, space_id: name, episode_id: name})
    end
  end

  @doc "How many connections a Sync opens beside its pool."
  @spec beside_pool() :: pos_integer()
  def beside_pool, do: @beside_pool

  @doc "The pool connection next to the Episode's own, for a retry after the first one failed."
  @spec alternate_connection(EpisodeKey.t()) :: GenServer.server()
  def alternate_connection(%EpisodeKey{} = episode), do: connection(episode, 1)

  # Postgres frees a session's connection slot only when it sees the peer die, and without probes a killed
  # or vanished Sync stays "connected" for the server default of 7200 s, which starves the next Sync of
  # slots at a deploy cutover. These probes make that 30 + 3 * 10 = 60 seconds. They are set after
  # connecting, not as startup parameters, because a pooler in front of Postgres may reject unknown
  # startup parameters while `set_config` always works.
  @keepalive_settings [
    {"tcp_keepalives_idle", "30"},
    {"tcp_keepalives_interval", "10"},
    {"tcp_keepalives_count", "3"}
  ]

  @doc false
  @spec keepalive_settings() :: [{String.t(), String.t()}]
  def keepalive_settings, do: @keepalive_settings

  @doc "Runs on every pooled connection right after it connects; the presence session calls it too."
  @spec apply_keepalives(DBConnection.conn()) :: :ok
  def apply_keepalives(connection) do
    for {name, value} <- @keepalive_settings do
      Postgrex.query!(connection, "select set_config($1, $2, false)", [name, value])
    end

    :ok
  end

  @spec connection_options(String.t()) :: {:ok, keyword()} | {:error, atom()}
  def connection_options(url) when is_binary(url) do
    uri = URI.parse(url)

    with true <- uri.scheme in ["postgres", "postgresql"],
         host when is_binary(host) and host != "" <- uri.host,
         {:ok, username, password} <- credentials(uri.userinfo),
         database when database != "" <- database_name(uri.path),
         {:ok, ssl_options} <- ssl_options(uri) do
      {:ok,
       [
         hostname: host,
         port: uri.port || 5432,
         username: username,
         password: password,
         database: database,
         types: ChalkSync.PostgresTypes,
         # Postgres ends a session whose transaction sits idle this long, so a stuck process cannot keep
         # holding row locks. Sync transactions time out after 3 s, far inside this bound.
         parameters: [application_name: "chalk-sync", idle_in_transaction_session_timeout: "60s"],
         after_connect: &apply_keepalives/1
       ] ++ ssl_options}
    else
      _ -> {:error, :invalid_database_url}
    end
  end

  def connection_options(_url), do: {:error, :invalid_database_url}

  @doc """
  Options for a connection that LISTENs. It reconnects by itself, and it is pinged from the moment it
  connects, so a network path that dies without closing is noticed even if no notification ever came.
  """
  @spec listener_options(String.t()) :: {:ok, keyword()} | {:error, atom()}
  def listener_options(url) do
    with {:ok, options} <- connection_options(url),
         do: {:ok, options ++ [auto_reconnect: true]}
  end

  @impl Supervisor
  def init(options) do
    url = Keyword.fetch!(options, :url)
    pool_size = Keyword.get(options, :pool_size, @default_pool_size)
    {:ok, connection_options} = connection_options(url)

    postgrex_options = connection_options ++ [backoff_max: 5_000, timeout: 2_000]

    children =
      [{Registry, keys: :unique, name: @registry}] ++
        Enum.map(Enum.to_list(0..(pool_size - 1)) ++ @purposes, fn key ->
          options = [name: via(key)] ++ queue(key) ++ postgrex_options
          Supervisor.child_spec({Postgrex, options}, id: {:postgrex, key})
        end)

    Supervisor.init(children, strategy: :one_for_one)
  end

  # An Episode has one connection, so all its people queue there. DBConnection turns away who waited twice the target,
  # once nobody got through faster for an interval. That has to happen before the two seconds a read may take here: a
  # read that runs out of time in the queue closes the connection for everybody. `ChalkSync.Database.Patience` asks
  # again for the person who waits.
  defp queue(shard) when is_integer(shard), do: [queue_target: 500, queue_interval: 500]
  defp queue(_purpose), do: [queue_target: 250, queue_interval: 2_000]

  defp index(episode, pool_size, offset) do
    rem(:erlang.phash2(EpisodeKey.authority_key(episode), pool_size) + offset, pool_size)
  end

  defp via(index), do: {:via, Registry, {@registry, index}}

  defp credentials(userinfo) when is_binary(userinfo) do
    case String.split(userinfo, ":", parts: 2) do
      [username, password] when username != "" ->
        {:ok, URI.decode(username), URI.decode(password)}

      _ ->
        {:error, :invalid_database_url}
    end
  end

  defp credentials(_userinfo), do: {:error, :invalid_database_url}

  defp database_name(path) when is_binary(path),
    do: path |> String.trim_leading("/") |> URI.decode()

  defp database_name(_path), do: ""

  defp ssl_options(uri) do
    mode = uri.query |> then(&(&1 || "")) |> URI.decode_query() |> Map.get("sslmode")

    case mode do
      "disable" ->
        {:ok, [ssl: false]}

      # As in libpq and the Go API, require encrypts without verifying the certificate: the Nightly host proof's
      # own Postgres container presents a self-signed one. The host controller keeps production on verify-full.
      "require" ->
        {:ok, [ssl: true, ssl_opts: [verify: :verify_none]]}

      "verify-full" ->
        {:ok,
         [
           ssl: true,
           ssl_opts: [verify: :verify_peer, cacerts: :public_key.cacerts_get()]
         ]}

      _ ->
        {:error, :invalid_database_url}
    end
  end
end
