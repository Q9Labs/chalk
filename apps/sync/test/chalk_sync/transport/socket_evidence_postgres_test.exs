defmodule ChalkSync.Transport.SocketEvidencePostgresTest do
  use ChalkSync.ServerCase, async: false

  alias ChalkSync.Auth.DevTokenVerifier
  alias ChalkSync.Stateholder.Operation
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.StuckDatabase
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.TestWSClient, as: Client
  alias ChalkSync.Transport.Socket.Evidence
  alias ChalkSync.UUID

  @database_url System.get_env("CHALK_SYNC_TEST_DATABASE_URL") ||
                  System.get_env("CHALK_DATABASE_URL")
  @journey "6f1c2b9e-3d4a-4c5b-8e7f-0a1b2c3d4e5f"
  @streams Map.new(["control", "media", "presence", "requests"], &{&1, %{"cursor" => nil}})

  setup_all do
    previous_stateholder = Application.get_env(:chalk_sync, :stateholder)
    previous_connections = Application.get_env(:chalk_sync, :database_connections)
    connections = SyncPostgres.start_connections(@database_url)
    Application.put_env(:chalk_sync, :stateholder, Postgres)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))

    on_exit(fn ->
      Application.put_env(:chalk_sync, :stateholder, previous_stateholder)
      restore_connections(previous_connections)
      Enum.each(connections, &TestProcess.stop/1)
    end)

    {:ok, connection: hd(connections)}
  end

  setup %{connection: connection} do
    seed = SyncPostgres.seed_episode(connection, 1)
    on_exit(fn -> SyncPostgres.cleanup(connection, seed.episode) end)
    {:ok, seed: seed}
  end

  test "a seat's socket records when it went live and why it closed", ctx do
    [identity] = ctx.seed.identities
    {:ok, client} = Client.connect(ctx.port, "/v1/sync")

    client =
      Client.send_json(client, %{
        "type" => "hello",
        "protocol" => 1,
        "token" => token(identity),
        "streams" => @streams,
        "journey_id" => @journey
      })

    assert {:json, %{"type" => "welcome"} = welcome, client} = Client.recv(client)
    client = Client.acknowledge_recovery(client, welcome)
    assert {:json, %{"type" => "recovery_complete"}, client} = Client.recv(client)

    live = await_record(ctx.connection, identity, "sync.socket.live")

    assert %{
             "kind" => "fact",
             "module" => "sync",
             "env" => "test",
             "journey_id" => @journey,
             "generation" => generation
           } = live

    assert generation == identity.participant_generation

    # A dropped connection, as when a phone loses its network: TCP closes with no WebSocket close frame.
    Client.close_tcp(client)
    closed = await_record(ctx.connection, identity, "sync.socket.closed")

    assert %{
             "sync_close_reason" => "transport_error",
             "socket_phase" => "live",
             "journey_id" => @journey
           } = closed

    assert is_integer(closed["socket_age_ms"])
  end

  test "a stuck outbox holds the person whose drawing was refused for one insert", ctx do
    [identity] = ctx.seed.identities
    state = %{identity: identity, phase: :live, observability: nil}
    frame = %{"command" => %{"kind" => "commit"}}
    refusal = %{"kind" => "rejected", "reason" => "capacity"}
    record = fn -> Evidence.annotation_receipt(state, "screen", frame, refusal) end

    assert {held, %{annotation_rejections: _}} = StuckDatabase.held("telemetry_outbox", record)
    assert held in 900..1_899
  end

  test "a seat whose Episode ended records the terminal close", ctx do
    [identity] = ctx.seed.identities
    end_episode(ctx.seed.episode)
    {:ok, client} = Client.connect(ctx.port, "/v1/sync")

    client =
      Client.send_json(client, %{
        "type" => "hello",
        "protocol" => 1,
        "token" => token(identity),
        "streams" => @streams
      })

    assert {:json, %{"type" => "welcome", "mode" => "terminal"}, _client} = Client.recv(client)

    assert %{"sync_close_reason" => "terminal_recovery"} =
             await_record(ctx.connection, identity, "sync.socket.closed")
  end

  # The socket process writes its record after the frame the client reads, so poll the outbox briefly.
  defp await_record(connection, identity, name, attempts \\ 50) do
    %{rows: rows} =
      Postgrex.query!(
        connection,
        """
        select payload->0->'attributes' from telemetry_outbox
        where tenant_id = $1 and payload->0->'attributes'->>'name' = $2
          and payload->0->'attributes'->>'participant_id' = $3
        """,
        [UUID.dump!(identity.episode.tenant_id), name, identity.participant_id]
      )

    case rows do
      [[record]] ->
        record

      [] when attempts > 0 ->
        Process.sleep(20)
        await_record(connection, identity, name, attempts - 1)
    end
  end

  defp end_episode(episode) do
    {:ok, operation} = Operation.new("socket_evidence_end", :tenant_end_episode, %{})
    {:ok, %{external_operation_id: id}} = Postgres.begin_internal_operation(episode, operation)

    {:ok, %{result: :applied}} =
      Postgres.finalize_operation(
        episode,
        id,
        {:applied, :episode_ended, %{"reason" => "tenant_recovery"}}
      )
  end

  defp token(identity),
    do:
      DevTokenVerifier.token(%{
        "tenant_id" => identity.episode.tenant_id,
        "space_id" => identity.episode.space_id,
        "episode_id" => identity.episode.episode_id,
        "participant_id" => identity.participant_id,
        "participant_generation" => identity.participant_generation,
        "admission_lifecycle_intent_id" => identity.admission_lifecycle_intent_id,
        "role" => identity.role || "owner",
        "capabilities" => identity.capabilities,
        "issued_at" => 1,
        "expires_at" => 4_102_444_800
      })

  defp restore_connections(nil), do: Application.delete_env(:chalk_sync, :database_connections)

  defp restore_connections(value),
    do: Application.put_env(:chalk_sync, :database_connections, value)
end
