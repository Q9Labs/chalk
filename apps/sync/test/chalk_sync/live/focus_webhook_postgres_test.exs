defmodule ChalkSync.Live.FocusWebhookPostgresTest do
  use ChalkSync.Live.FocusPostgresCase, async: false

  alias ChalkSync.Live.Episode, as: LiveEpisode
  alias ChalkSync.Live.Episode.FocusWebhooks
  alias ChalkSync.TestWSClient, as: Client
  alias ChalkSync.UUID
  alias ChalkSync.Webhooks.FocusProducer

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

  test "a failed Focus webhook can retry and a durable transition does not duplicate", %{
    connection: connection,
    fixture: fixture,
    guest: guest
  } do
    subscribe_focus_webhook(connection, fixture.episode.tenant_id)

    object = %{
      id: guest.participant_id,
      identity_id: nil,
      space_id: fixture.episode.space_id,
      episode_id: fixture.episode.episode_id,
      app_state: "active",
      windowed: true,
      step_away_reason: nil,
      other_tabs_allowed: false,
      since: DateTime.utc_now()
    }

    transition_key = "focus_changed:test:durable-transition"
    assert :error = FocusProducer.produce(fixture.episode, %{object | since: nil}, transition_key)
    assert :inserted = FocusProducer.produce(fixture.episode, object, transition_key)

    assert :duplicate =
             FocusProducer.produce(
               fixture.episode,
               %{object | since: DateTime.add(object.since, 1, :second)},
               transition_key
             )

    assert [[1]] =
             Postgrex.query!(
               connection,
               "select count(*) from webhook_events where tenant_id=$1 and semantic_transition_key=$2",
               [UUID.dump!(fixture.episode.tenant_id), transition_key]
             ).rows
  end

  test "a conflicting Focus fact leaves the replacement app report emittable", %{
    connection: connection,
    fixture: fixture,
    host: host,
    guest: guest
  } do
    subscribe_focus_webhook(connection, fixture.episode.tenant_id)
    step_id = UUID.generate()

    Postgrex.query!(
      connection,
      "insert into episode_focus_step_aways (tenant_id,space_id,episode_id,participant_id,actor_participant_id,id,reason) values ($1,$2,$3,$4,$5,$6,'reading')",
      [
        UUID.dump!(fixture.episode.tenant_id),
        UUID.dump!(fixture.episode.space_id),
        UUID.dump!(fixture.episode.episode_id),
        UUID.dump!(guest.participant_id),
        UUID.dump!(host.participant_id),
        UUID.dump!(step_id)
      ]
    )

    transition_key =
      "focus_changed:#{guest.participant_id}:facts:open:#{step_id}/none"

    object = %{
      id: guest.participant_id,
      identity_id: nil,
      space_id: fixture.episode.space_id,
      episode_id: fixture.episode.episode_id,
      app_state: "active",
      windowed: true,
      step_away_reason: "reading",
      other_tabs_allowed: false,
      since: DateTime.utc_now()
    }

    assert :inserted = FocusProducer.produce(fixture.episode, object, transition_key)

    socket = self()
    authority = %{participant_id: guest.participant_id, generation: guest.participant_generation}
    report = %{state: "background", windowed: true, started_at_ms: 1_000}

    previous_fact = %{
      step_away_reason: nil,
      other_tabs_allowed: false,
      transition_key: "none/none"
    }

    live =
      %{
        LiveEpisode.new(fixture.episode)
        | connections: %{socket => authority},
          app_states: %{socket => report},
          focus_facts: %{guest.participant_id => previous_fact}
      }

    next = FocusWebhooks.sync_facts(live, true)
    refute Map.has_key?(next.focus_webhooks, {socket, report.started_at_ms})

    assert :inserted = FocusWebhooks.produce_changed(next, authority, report)

    bodies = focus_webhook_bodies(connection, fixture.episode.tenant_id)
    assert length(bodies) == 2
    assert Enum.any?(bodies, &String.contains?(&1, ~s("app_state":"background")))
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
end
