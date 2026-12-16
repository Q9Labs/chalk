defmodule ChalkSync.EnforcedEntryCoordinatorPostgresTest do
  # The first event of an Episode is the join an entering socket confirms under enforced entry
  # ownership. Its coordinator still holds the genesis head (revision 0) it recovered the socket at,
  # and must deliver that join as the next event instead of making every socket reconnect.
  use ChalkSync.ServerCase, async: false

  alias ChalkSync.Auth.DevTokenVerifier
  alias ChalkSync.Episodes.Coordinator
  alias ChalkSync.Fanout.PostgresNotifications
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.Stateholder.Postgres.Transaction
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.TestWSClient, as: Client

  @database_url System.get_env("CHALK_SYNC_TEST_DATABASE_URL") ||
                  System.get_env("CHALK_DATABASE_URL")

  @hello_fixture Path.expand("../fixtures/published-entry-hellos.json", __DIR__)
  @external_resource @hello_fixture

  # The coordinator repairs its head every 5 seconds; watching past that covers the periodic read.
  @watch_ms 6_000

  setup_all do
    previous = Application.get_env(:chalk_sync, :database_connections)
    stateholder = Application.fetch_env!(:chalk_sync, :stateholder)
    connections = SyncPostgres.start_connections(@database_url)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))
    Application.put_env(:chalk_sync, :stateholder, Postgres)

    on_exit(fn ->
      Application.put_env(:chalk_sync, :stateholder, stateholder)

      if previous,
        do: Application.put_env(:chalk_sync, :database_connections, previous),
        else: Application.delete_env(:chalk_sync, :database_connections)

      Enum.each(connections, &TestProcess.stop/1)
    end)

    {:ok, connection: hd(connections)}
  end

  setup %{connection: connection} do
    Postgrex.query!(
      connection,
      "update sync_entry_rollout set enforced=true,enforced_at=coalesce(enforced_at,now()),release_id=coalesce(release_id,'test')",
      []
    )

    Transaction.forget_enforcement()

    # Production coordinators learn of commits made elsewhere through these head hints.
    start_supervised!(
      {PostgresNotifications,
       url: @database_url,
       name: :"enforced_entry_notifications_#{System.unique_integer([:positive])}"}
    )

    # A real Episode starts from its configured deadline, so its genesis state is not the default one.
    policy =
      Map.put(
        SyncPostgres.PendingJoin.pending_join_policy(),
        :deadline_at_ms,
        System.system_time(:millisecond) + 3_600_000
      )

    fixture = SyncPostgres.seed_pending_join(connection, policy)
    on_exit(fn -> SyncPostgres.cleanup(connection, fixture.episode) end)
    %{fixture: fixture}
  end

  test "an entered frame reaches the socket as the next event without a snapshot reconnect", %{
    port: port,
    fixture: fixture
  } do
    client = enter_at_genesis(port, fixture.identity)
    client = Client.send_json(client, %{"type" => "entered"})

    frames = watch(client)
    assert Enum.any?(frames, &match?(%{"type" => "entered_ack"}, &1))
    assert_joined_at_revision_one(frames)
  end

  test "a coordinator at the genesis head replays a join committed outside it", %{
    port: port,
    fixture: fixture
  } do
    client = enter_at_genesis(port, fixture.identity)

    # The join commits without this socket's coordinator seeing the event; only its head hint arrives.
    admitted = %{fixture.identity | entry_generation: 1}
    assert {:ok, %{result: :applied, revision: 1}} = Postgres.confirm_admission(admitted)
    Coordinator.hint(fixture.episode, 1)

    assert_joined_at_revision_one(watch(client))
  end

  defp enter_at_genesis(port, identity) do
    capture = @hello_fixture |> File.read!() |> JSON.decode!() |> List.last()
    {:ok, client} = Client.connect(port, "/v1/sync?entry_confirmation=1&entry_generation=new")
    on_exit(fn -> Client.close_tcp(client) end)
    client = Client.send_json(client, Map.put(capture["hello"], "token", token(identity)))

    assert {:json, %{"type" => "welcome", "mode" => "snapshot"} = welcome, client} =
             Client.recv(client)

    assert welcome["head"]["revision"] == 0
    client = Client.acknowledge_recovery(client, welcome)
    assert {:json, %{"type" => "recovery_complete"}, client} = Client.recv(client)
    client
  end

  # Every frame until the watch ends; a close fails the test with what came before it.
  defp watch(client, frames \\ [], deadline \\ nil) do
    deadline = deadline || System.monotonic_time(:millisecond) + @watch_ms
    remaining = deadline - System.monotonic_time(:millisecond)

    if remaining <= 0 do
      Enum.reverse(frames)
    else
      case Client.recv(client, remaining) do
        {:json, frame, client} ->
          watch(client, [frame | frames], deadline)

        {:error, :timeout} ->
          Enum.reverse(frames)

        {:closed, code, reason, _client} ->
          flunk("socket closed #{code} #{inspect(reason)} after #{inspect(Enum.reverse(frames))}")

        other ->
          flunk("unexpected socket result #{inspect(other)} after #{inspect(frames)}")
      end
    end
  end

  defp assert_joined_at_revision_one(frames) do
    events = for %{"type" => "event", "stream" => "control"} = event <- frames, do: event
    assert [%{"name" => "participant_joined", "revision" => 1}] = events
  end

  defp token(identity) do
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
