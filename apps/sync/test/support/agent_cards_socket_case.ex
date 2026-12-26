defmodule ChalkSync.AgentCards.SocketCase do
  @moduledoc "Shared Postgres socket setup and helpers for agents extension tests."
  use ExUnit.CaseTemplate

  alias ChalkSync.AgentCards.Fanout.PostgresNotifications
  alias ChalkSync.Auth.DevTokenVerifier
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.TestWSClient, as: Client

  using do
    quote do
      import ChalkSync.AgentCards.SocketCase
    end
  end

  def database_url do
    System.get_env("CHALK_SYNC_TEST_DATABASE_URL") ||
      System.get_env("CHALK_DATABASE_URL")
  end

  setup_all context do
    connections = SyncPostgres.start_connections(database_url(), 4)

    previous =
      for key <- [:stateholder, :database_connections],
          into: %{},
          do: {key, Application.get_env(:chalk_sync, key)}

    Application.put_env(:chalk_sync, :stateholder, Postgres)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))

    unique = System.unique_integer([:positive])
    listener_name = String.to_atom("agents_listener_#{unique}")
    listener = SyncPostgres.start_listener(listener_name)

    {:ok, notifications} =
      PostgresNotifications.start_link(
        listener: listener_name,
        reader: Map.get(context, :notifications_reader, ChalkSync.AgentCards.Repository),
        name: String.to_atom("agents_notifications_#{unique}")
      )

    on_exit(fn ->
      for {key, value} <- previous, do: SyncPostgres.restore_env(key, value)
      TestProcess.stop(notifications)
      TestProcess.stop(listener)
      for pid <- connections, do: TestProcess.stop(pid)
    end)

    {:ok, connection: hd(connections)}
  end

  setup do
    pid =
      start_supervised!(
        {Bandit,
         plug: ChalkSync.Transport.Router,
         ip: {127, 0, 0, 1},
         port: 0,
         websocket_options: ChalkSync.Application.websocket_options()}
      )

    {:ok, {_ip, port}} = ThousandIsland.listener_info(pid)
    {:ok, port: port}
  end

  setup %{connection: connection} do
    fixture =
      SyncPostgres.seed_episode(connection, 4, %{}, %{
        participants: [
          %{role: "owner"},
          %{role: "collaborator", identity_kind: "agent"},
          %{role: "collaborator"},
          %{role: "collaborator"}
        ]
      })

    on_exit(fn -> SyncPostgres.cleanup(connection, fixture.episode) end)
    [owner, agent, first, second] = fixture.identities
    {:ok, fixture: fixture, owner: owner, agent: agent, first: first, second: second}
  end

  def text_blocks, do: [%{"type" => "text", "text" => "hello"}]

  def card(revision, audience, blocks, actions \\ []) do
    %{
      "card_id" => "card-1",
      "revision" => revision,
      "state" => "open",
      "audience" => audience,
      "responders" => nil,
      "blocks" => blocks,
      "actions" => actions
    }
  end

  def session(port, path, identity) do
    {:ok, client} = Client.connect(port, path)
    client = hello(client, identity)

    assert {:json, %{"type" => "welcome", "agents" => true} = welcome, client} =
             Client.recv(client)

    client = Client.acknowledge_recovery(client, welcome)
    client = recover(client)
    {snapshot, client} = agent_snapshot(client)
    {:ok, _drained, client} = Client.drain(client)
    {client, snapshot}
  end

  def hello(client, identity),
    do:
      Client.send_json(client, %{
        "type" => "hello",
        "protocol" => 1,
        "token" => token(identity),
        "streams" =>
          Map.new(["control", "media", "presence", "requests"], &{&1, %{"cursor" => nil}})
      })

  def recover(client) do
    case Client.recv(client) do
      {:json, %{"type" => "recovery_complete"}, client} -> client
      {:json, _frame, client} -> recover(client)
    end
  end

  def assert_no_agent_frame(client) do
    case Client.recv(client, 150) do
      {:error, :timeout} -> :ok
      {:json, %{"type" => "agent_" <> _rest}, _client} -> flunk("unexpected agents frame")
      {:json, _frame, client} -> assert_no_agent_frame(client)
    end
  end

  def recv_protocol_error(client) do
    case Client.recv(client) do
      {:json, %{"type" => "error", "code" => "protocol_error"}, client} -> client
      {:json, _frame, client} -> recv_protocol_error(client)
    end
  end

  def recv_agent_frame(client) do
    case Client.recv(client) do
      {:json, %{"type" => "agent_" <> _rest} = frame, client} -> {:json, frame, client}
      {:json, _frame, client} -> recv_agent_frame(client)
    end
  end

  def recv_agent_type(client, type) do
    case recv_agent_frame(client) do
      {:json, %{"type" => ^type} = frame, client} -> {:json, frame, client}
      {:json, _frame, client} -> recv_agent_type(client, type)
    end
  end

  def agent_snapshot(client, timeout \\ 2_000) do
    case Client.recv(client, timeout) do
      {:json, %{"type" => "agents_snapshot"} = snapshot, client} -> {snapshot, client}
      {:json, _frame, client} -> agent_snapshot(client, timeout)
    end
  end

  def send_frame(client, frame), do: Client.send_json(client, frame)

  def token(identity) do
    DevTokenVerifier.token(%{
      "tenant_id" => identity.episode.tenant_id,
      "space_id" => identity.episode.space_id,
      "episode_id" => identity.episode.episode_id,
      "participant_id" => identity.participant_id,
      "participant_generation" => identity.participant_generation,
      "admission_lifecycle_intent_id" => identity.admission_lifecycle_intent_id,
      "role" => identity.role,
      "capabilities" => identity.capabilities,
      "issued_at" => 1,
      "expires_at" => 4_102_444_800
    })
  end
end
