defmodule ChalkSync.Live.FocusWebhookPostgresTest do
  use ChalkSync.ServerCase, async: false

  alias ChalkSync.Auth.DevTokenVerifier
  alias ChalkSync.Episodes.Reducer
  alias ChalkSync.Live.MediaPlaneTestAdapter
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestWSClient, as: Client
  alias ChalkSync.UUID

  @database_url System.get_env("CHALK_SYNC_TEST_DATABASE_URL") ||
                  System.get_env("CHALK_DATABASE_URL")

  setup_all do
    connections = SyncPostgres.start_connections(@database_url, 4)

    previous =
      for key <- [:stateholder, :database_connections, :media_plane],
          into: %{},
          do: {key, Application.get_env(:chalk_sync, key)}

    Application.put_env(:chalk_sync, :stateholder, Postgres)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))

    {:ok, adapter} =
      MediaPlaneTestAdapter.start_link(outcomes: %{observe_episode_publications: {:ok, []}})

    Application.put_env(:chalk_sync, :media_plane, {MediaPlaneTestAdapter, adapter})

    on_exit(fn ->
      for {key, value} <- previous do
        if value,
          do: Application.put_env(:chalk_sync, key, value),
          else: Application.delete_env(:chalk_sync, key)
      end

      for pid <- connections, do: ChalkSync.TestProcess.stop(pid)
    end)

    {:ok, connection: hd(connections)}
  end

  setup %{connection: connection} do
    fixture =
      SyncPostgres.seed_episode(connection, 3, %{focus: %{"enabled" => true}}, %{
        participants: [
          %{
            capabilities:
              Reducer.new(UUID.generate()).role_capabilities["owner"] --
                ["focus.exempt"]
          },
          %{role: "observer"},
          %{role: "collaborator"}
        ]
      })

    on_exit(fn -> SyncPostgres.cleanup(connection, fixture.episode) end)
    [host, guest, collaborator] = fixture.identities
    {:ok, fixture: fixture, host: host, guest: guest, collaborator: collaborator}
  end

  test "a step away and an allowance are recorded and shown to viewers", %{
    port: port,
    connection: connection,
    fixture: fixture,
    host: host,
    guest: guest
  } do
    subscribe_focus_webhook(connection, fixture.episode.tenant_id)
    path = "/v1/sync?app_state=1"
    {_welcome, _items, sender} = session(port, path, guest)
    {_welcome, _items, viewer} = session(port, path, host)
    sender = send_state(sender, "active", true)
    assert {%{"focus_app_state" => "active"}, viewer} = next_presence_item(viewer, guest)

    {ack, sender} = command(sender, "set_focus_step_away", %{"reason" => "reading"})
    assert %{"type" => "ack", "outcome" => "committed"} = ack

    assert {%{"focus_step_away_reason" => "reading"}, viewer} =
             next_presence_item(viewer, guest)

    {ack, sender} = command(sender, "clear_focus_step_away", %{})
    assert %{"type" => "ack", "outcome" => "committed"} = ack

    assert {back, viewer} = next_presence_item(viewer, guest)
    refute Map.has_key?(back, "focus_step_away_reason")

    {ack, viewer} = command(viewer, "open_focus_allowance", %{"minutes" => 5})
    assert %{"type" => "ack", "outcome" => "committed"} = ack

    wait_until(fn ->
      focus_webhook_bodies(connection, fixture.episode.tenant_id)
      |> Enum.any?(&String.contains?(&1, ~s("other_tabs_allowed":true)))
    end)

    {ack, viewer} = command(viewer, "close_focus_allowance", %{})
    assert %{"type" => "ack", "outcome" => "committed"} = ack

    [[allowances]] =
      Postgrex.query!(
        connection,
        "select count(*) from episode_focus_allow_windows where tenant_id=$1 and space_id=$2 and episode_id=$3 and ended_at is not null",
        [
          ChalkSync.UUID.dump!(fixture.episode.tenant_id),
          ChalkSync.UUID.dump!(fixture.episode.space_id),
          ChalkSync.UUID.dump!(fixture.episode.episode_id)
        ]
      ).rows

    assert allowances == 1

    wait_until(fn ->
      focus_webhook_bodies(connection, fixture.episode.tenant_id)
      |> Enum.any?(&String.contains?(&1, ~s("step_away_reason":"reading")))
    end)

    Client.close_tcp(sender)
    Client.close_tcp(viewer)
  end

  defp subscribe_focus_webhook(connection, tenant_id) do
    endpoint_id = UUID.generate()
    revision_id = UUID.generate()

    Postgrex.transaction(connection, fn transaction ->
      Postgrex.query!(
        transaction,
        "insert into webhook_endpoints (id, tenant_id, name, enabled, revision, current_target_revision, current_secret_ciphertext) values ($1,$2,$3,true,1,1,$4)",
        [UUID.dump!(endpoint_id), UUID.dump!(tenant_id), "Focus events", <<1>>]
      )

      Postgrex.query!(
        transaction,
        "insert into webhook_endpoint_revisions (id, tenant_id, endpoint_id, revision, url_ciphertext, url_redacted, api_version, event_types) values ($1,$2,$3,1,$4,$5,1,$6)",
        [
          UUID.dump!(revision_id),
          UUID.dump!(tenant_id),
          UUID.dump!(endpoint_id),
          <<1>>,
          "https://example.com/focus",
          ["participant.focus_changed"]
        ]
      )
    end)
  end

  defp focus_webhook_bodies(connection, tenant_id) do
    Postgrex.query!(
      connection,
      "select convert_from(body, 'UTF8') from webhook_events where tenant_id=$1 and event_name='participant.focus_changed' order by created_at",
      [UUID.dump!(tenant_id)]
    ).rows
    |> Enum.map(fn [body] -> body end)
  end

  defp wait_until(condition, attempts \\ 200) do
    cond do
      condition.() ->
        :ok

      attempts == 0 ->
        raise "condition not met"

      true ->
        Process.sleep(10)
        wait_until(condition, attempts - 1)
    end
  end

  defp command(client, name, payload) do
    id = UUID.generate()

    client =
      Client.send_json(client, %{
        "type" => "command",
        "command_id" => id,
        "name" => name,
        "payload" => payload
      })

    receive_ack(client, id)
  end

  defp receive_ack(client, id) do
    case Client.recv(client) do
      {:json, %{"command_id" => ^id} = response, client} -> {response, client}
      {:json, _other, client} -> receive_ack(client, id)
    end
  end

  defp session(port, path, identity) do
    {:ok, client} = Client.connect(port, path)

    client =
      Client.send_json(client, %{
        "type" => "hello",
        "protocol" => 1,
        "token" => token(identity),
        "streams" =>
          Map.new(["control", "media", "presence", "requests"], &{&1, %{"cursor" => nil}})
      })

    assert {:json, %{"type" => "welcome", "mode" => "snapshot"} = welcome, client} =
             Client.recv(client)

    client = Client.acknowledge_recovery(client, welcome)
    {items, client} = recover(client, [])
    {welcome, items, client}
  end

  defp recover(client, items) do
    case Client.recv(client) do
      {:json, %{"type" => "recovery_complete"}, client} ->
        {items, client}

      {:json, %{"type" => "projection_snapshot", "stream" => "presence", "items" => found},
       client} ->
        recover(client, found)

      {:json, _other, client} ->
        recover(client, items)
    end
  end

  defp send_state(client, state, windowed),
    do:
      Client.send_json(client, %{
        "type" => "app_state_set",
        "state" => state,
        "windowed" => windowed
      })

  defp next_presence_item(client, identity) do
    case Client.recv(client) do
      {:json, %{"type" => "projection_event", "stream" => "presence", "item" => item}, client} ->
        if item["participant_id"] == identity.participant_id,
          do: {item, client},
          else: next_presence_item(client, identity)

      {:json, _other, client} ->
        next_presence_item(client, identity)
    end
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
