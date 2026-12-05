defmodule ChalkSync.Live.FocusWebhookPostgresTest do
  use ExUnit.Case, async: false

  alias ChalkSync.Live.Episode, as: LiveEpisode
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.UUID

  @database_url System.get_env("CHALK_SYNC_TEST_DATABASE_URL") ||
                  System.get_env("CHALK_DATABASE_URL")
  if is_nil(@database_url), do: @moduletag(skip: "set CHALK_SYNC_TEST_DATABASE_URL")

  setup_all do
    previous = Application.get_env(:chalk_sync, :database_connections)
    connections = SyncPostgres.start_connections(@database_url, 2)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))

    on_exit(fn ->
      if previous,
        do: Application.put_env(:chalk_sync, :database_connections, previous),
        else: Application.delete_env(:chalk_sync, :database_connections)

      Enum.each(connections, &TestProcess.stop/1)
    end)

    {:ok, connection: hd(connections)}
  end

  setup %{connection: connection} do
    fixture = SyncPostgres.seed_episode(connection, 2, %{focus: %{"enabled" => true}})

    subscribe_focus_webhook(connection, fixture.episode.tenant_id)
    on_exit(fn -> SyncPostgres.cleanup(connection, fixture.episode) end)
    [host, guest] = fixture.identities
    {:ok, fixture: fixture, host: host, guest: guest}
  end

  test "a hidden app-state report during a step away carries the reason", %{
    connection: connection,
    fixture: fixture,
    host: host,
    guest: guest
  } do
    insert_step_away(connection, fixture, guest, host, "reading")
    emit_background_report(fixture, guest, System.system_time(:millisecond) - 20_000)

    assert [object] = focus_objects(connection, fixture.episode.tenant_id)
    assert object["app_state"] == "background"
    assert object["step_away_reason"] == "reading"
    assert object["other_tabs_allowed"] == false
  end

  test "hidden app-state reports carry whether an allowance is open", %{
    connection: connection,
    fixture: fixture,
    host: host,
    guest: guest
  } do
    open_allowance(connection, fixture, host)
    now_ms = System.system_time(:millisecond)
    emit_background_report(fixture, guest, now_ms - 20_000)

    close_allowance(connection, fixture)
    emit_background_report(fixture, guest, now_ms - 19_000)

    assert [open, closed] = focus_objects(connection, fixture.episode.tenant_id)
    assert open["other_tabs_allowed"] == true
    assert closed["other_tabs_allowed"] == false
  end

  defp emit_background_report(fixture, identity, started_at_ms) do
    socket = self()

    authority = %{
      participant_id: identity.participant_id,
      generation: identity.participant_generation,
      identity_id: identity.identity_id
    }

    report = %{state: "background", windowed: false, started_at_ms: started_at_ms}

    live = %{
      LiveEpisode.new(fixture.episode)
      | connections: %{socket => authority},
        app_states: %{socket => report}
    }

    next = LiveEpisode.emit_held_focus(live, socket, started_at_ms)
    assert Map.has_key?(next.focus_webhooks, {socket, started_at_ms})
  end

  defp insert_step_away(connection, fixture, participant, actor, reason) do
    Postgrex.query!(
      connection,
      "insert into episode_focus_step_aways (tenant_id,space_id,episode_id,participant_id,actor_participant_id,reason) values ($1,$2,$3,$4,$5,$6)",
      scope(fixture) ++
        [
          UUID.dump!(participant.participant_id),
          UUID.dump!(actor.participant_id),
          reason
        ]
    )
  end

  defp open_allowance(connection, fixture, actor) do
    Postgrex.query!(
      connection,
      "insert into episode_focus_allow_windows (tenant_id,space_id,episode_id,actor_participant_id,ends_at) values ($1,$2,$3,$4,now() + interval '5 minutes')",
      scope(fixture) ++ [UUID.dump!(actor.participant_id)]
    )
  end

  defp close_allowance(connection, fixture) do
    Postgrex.query!(
      connection,
      "update episode_focus_allow_windows set ended_at=now() where tenant_id=$1 and space_id=$2 and episode_id=$3 and ended_at is null",
      scope(fixture)
    )
  end

  defp scope(fixture) do
    [
      UUID.dump!(fixture.episode.tenant_id),
      UUID.dump!(fixture.episode.space_id),
      UUID.dump!(fixture.episode.episode_id)
    ]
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

  defp focus_objects(connection, tenant_id) do
    Postgrex.query!(
      connection,
      "select convert_from(body, 'UTF8') from webhook_events where tenant_id=$1 and event_name='participant.focus_changed' order by occurred_at",
      [UUID.dump!(tenant_id)]
    ).rows
    |> Enum.map(fn [body] -> JSON.decode!(body)["data"]["object"] end)
  end
end
