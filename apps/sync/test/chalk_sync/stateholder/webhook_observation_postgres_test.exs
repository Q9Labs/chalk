defmodule ChalkSync.Stateholder.WebhookObservationPostgresTest do
  @moduledoc """
  These reads only write a log line about work that is already committed, on the connection of the person who asked
  for it. A stuck database may hold that person for one read, not for the library's retries of it.
  """
  use ExUnit.Case, async: false

  alias ChalkSync.Stateholder.Operation
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.Stateholder.Postgres.WebhookObservation
  alias ChalkSync.StuckDatabase
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.UUID
  alias ChalkSync.Webhooks.SQL, as: WebhookSQL

  @database_url System.get_env("CHALK_SYNC_TEST_DATABASE_URL") ||
                  System.get_env("CHALK_DATABASE_URL")
  if is_nil(@database_url), do: @moduletag(skip: "set CHALK_SYNC_TEST_DATABASE_URL")

  setup_all do
    previous = Application.get_env(:chalk_sync, :database_connections)
    connections = SyncPostgres.start_connections(@database_url, 2)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))

    on_exit(fn ->
      SyncPostgres.restore_env(:database_connections, previous)
      Enum.each(connections, &TestProcess.stop/1)
    end)

    {:ok, connection: hd(connections)}
  end

  setup %{connection: connection} do
    seed = SyncPostgres.seed_episode(connection, 1)
    on_exit(fn -> SyncPostgres.cleanup(connection, seed.episode) end)
    {:ok, episode: seed.episode}
  end

  # Reading by key prefix went through every event the Tenant had, for each transition of every Episode.
  test "finds a transition's own event, and the departures only when the Episode ended", %{
    connection: connection,
    episode: episode
  } do
    [[participant]] =
      Postgrex.query!(connection, "select id::text from participants where episode_id = $1", [
        UUID.dump!(episode.episode_id)
      ]).rows

    ended = "sync_external:#{UUID.generate()}:episode.ended"

    for key <- [
          ended,
          "episode_end:#{episode.episode_id}:participant:#{participant}",
          "episode_end:#{UUID.generate()}:participant:#{participant}",
          "another_transition"
        ],
        do: insert_event(connection, episode, key)

    found = fn ended_episode ->
      Postgrex.query!(connection, WebhookSQL.production_summary(), [
        UUID.dump!(episode.tenant_id),
        ended,
        ended_episode
      ]).rows
      |> Enum.map(&hd/1)
      |> Enum.sort()
    end

    assert found.(nil) == ["episode.ended"]
    assert found.(UUID.dump!(episode.episode_id)) == ["episode.ended", "participant.left"]
  end

  test "a stuck webhook table holds the caller for one read", %{episode: episode} do
    decision = %{result: :applied, event: %{name: "participant_joined"}}

    observe = fn -> WebhookObservation.lifecycle(episode, UUID.generate(), decision) end

    assert {held, :ok} = StuckDatabase.held("webhook_events", observe)
    assert held in 1_900..3_799
  end

  test "a stuck Episode table holds the caller for one read", %{episode: episode} do
    {:ok, operation} = Operation.new("end_" <> UUID.generate(), :tenant_end_episode, %{})
    {:ok, %{external_operation_id: id}} = Postgres.begin_internal_operation(episode, operation)
    decision = %{result: :applied, delivery: :original}

    observe = fn -> WebhookObservation.external_operation(episode, id, decision) end

    assert {held, :ok} = StuckDatabase.held("episodes", observe)
    assert held in 1_900..3_799
  end

  defp insert_event(connection, episode, key) do
    name =
      if String.starts_with?(key, "episode_end:"), do: "participant.left", else: "episode.ended"

    Postgrex.query!(
      connection,
      """
      insert into webhook_events (id, tenant_id, event_name, api_version, occurred_at, body, body_sha256,
        semantic_transition_key, resource_type, resource_id, journey_id)
      values (gen_random_uuid(), $1, $2, 1, now(), '{}', sha256('{}'), $3, 'episode', $4, gen_random_uuid())
      """,
      [UUID.dump!(episode.tenant_id), name, key, UUID.dump!(episode.episode_id)]
    )
  end
end
