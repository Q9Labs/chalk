defmodule ChalkSync.Retention.AgentCardsCleanupTest do
  use ExUnit.Case, async: false

  alias ChalkSync.AgentCards
  alias ChalkSync.Retention.CleanupWorker
  alias ChalkSync.Stateholder.Operation
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.UUID

  @database_url System.get_env("CHALK_SYNC_TEST_DATABASE_URL") ||
                  System.get_env("CHALK_DATABASE_URL")

  setup_all do
    connections = SyncPostgres.start_connections(@database_url, 4)
    [control] = SyncPostgres.start_connections(@database_url, 1)

    previous =
      for key <- [:stateholder, :database_connections],
          into: %{},
          do: {key, Application.get_env(:chalk_sync, key)}

    Application.put_env(:chalk_sync, :stateholder, Postgres)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))

    on_exit(fn ->
      for {key, value} <- previous, do: ChalkSync.SyncPostgres.restore_env(key, value)
      for pid <- [control | connections], do: TestProcess.stop(pid)
    end)

    {:ok, connection: control}
  end

  test "retention deletes agent cards and responses with the episode", %{connection: connection} do
    fixture =
      SyncPostgres.seed_episode(connection, 2, %{}, %{
        participants: [
          %{role: "owner", identity_kind: "agent"},
          %{role: "collaborator"}
        ]
      })

    on_exit(fn -> SyncPostgres.cleanup(connection, fixture.episode) end)
    [agent, first] = fixture.identities

    card = %{
      "card_id" => "card-retention",
      "revision" => 1,
      "state" => "open",
      "audience" => [first.participant_id],
      "responders" => nil,
      "blocks" => [
        %{
          "type" => "rating",
          "id" => "score",
          "label" => "Score",
          "scale" => 5,
          "required" => true
        }
      ],
      "actions" => [%{"id" => "submit", "label" => "Submit", "style" => "primary"}]
    }

    assert {:ok, %{"outcome" => "accepted"}} = AgentCards.send_card(agent, card)

    assert {:ok, %{"outcome" => "accepted"}} =
             AgentCards.respond(first, %{
               "card_id" => "card-retention",
               "revision" => 1,
               "action_id" => "submit",
               "values" => %{"score" => 5}
             })

    assert count(connection, fixture.episode, "sync_agent_cards") == 1
    assert count(connection, fixture.episode, "sync_agent_card_responses") == 1

    assert {:ok, %{"outcome" => "accepted"}} =
             AgentCards.send_private(first, %{
               "client_message_id" => UUID.generate(),
               "to_participant_id" => agent.participant_id,
               "text" => "private"
             })

    assert count(connection, fixture.episode, "sync_agent_private_messages") == 1

    end_episode(fixture.episode)
    reconcile_fixture_counters(connection, fixture.episode)

    Postgrex.query!(
      connection,
      "update episodes set ended_at = now() - interval '8 days' where tenant_id=$1 and id=$2",
      [UUID.dump!(fixture.episode.tenant_id), UUID.dump!(fixture.episode.episode_id)]
    )

    assert {:ok, %CleanupWorker.Result{episodes: 1, held: []}} =
             CleanupWorker.run_once(connection, batch_size: 4)

    assert count(connection, fixture.episode, "sync_agent_cards") == 0
    assert count(connection, fixture.episode, "sync_agent_card_responses") == 0
    assert count(connection, fixture.episode, "sync_agent_private_messages") == 0
  end

  test "the rollback sweep deletes agents rows already marked cleaned in bounded batches", %{
    connection: connection
  } do
    fixture =
      SyncPostgres.seed_episode(connection, 2, %{}, %{
        participants: [
          %{role: "owner", identity_kind: "agent"},
          %{role: "collaborator"}
        ]
      })

    on_exit(fn -> SyncPostgres.cleanup(connection, fixture.episode) end)
    [agent, first] = fixture.identities

    Postgrex.query!(
      connection,
      """
      insert into sync_agent_private_messages (
        tenant_id,space_id,episode_id,message_id,client_message_id,
        from_participant_id,to_participant_id,display_name,text,created_at
      )
      select $1,$2,$3,gen_random_uuid(),gen_random_uuid(),$4,$5,'Participant','x',now()
      from generate_series(1,501)
      """,
      [
        UUID.dump!(fixture.episode.tenant_id),
        UUID.dump!(fixture.episode.space_id),
        UUID.dump!(fixture.episode.episode_id),
        UUID.dump!(first.participant_id),
        UUID.dump!(agent.participant_id)
      ]
    )

    end_episode(fixture.episode)
    reconcile_fixture_counters(connection, fixture.episode)

    params = [UUID.dump!(fixture.episode.tenant_id), UUID.dump!(fixture.episode.episode_id)]

    Postgrex.query!(
      connection,
      "update episodes set ended_at = now() - interval '8 days' where tenant_id=$1 and id=$2",
      params
    )

    Postgrex.query!(
      connection,
      "update sync_episode_control
      set retention_checkpoint_revision=control_revision,
          retention_checkpoint_state_digest=state_digest,
          retention_checkpoint_event_count=control_revision,
          retention_deleted_event_rows=control_revision,
          retention_cleaned_at=now()
      where tenant_id=$1 and episode_id=$2",
      params
    )

    assert {:ok, %CleanupWorker.Result{held: [], agent_episodes: 1}} =
             CleanupWorker.run_once(connection, batch_size: 4)

    assert count(connection, fixture.episode, "sync_agent_private_messages") == 0

    assert {:ok, %CleanupWorker.Result{agent_episodes: 0}} =
             CleanupWorker.run_once(connection, batch_size: 4)
  end

  test "an Episode that cannot be cleaned yet shows as lag", %{connection: connection} do
    fixture = SyncPostgres.seed_episode(connection, 1, %{}, %{participants: [%{role: "owner"}]})
    on_exit(fn -> SyncPostgres.cleanup(connection, fixture.episode) end)
    end_episode(fixture.episode)
    reconcile_fixture_counters(connection, fixture.episode)
    params = [UUID.dump!(fixture.episode.tenant_id), UUID.dump!(fixture.episode.episode_id)]

    ended = fn ago ->
      Postgrex.query!(
        connection,
        "update episodes set ended_at = now() - interval '#{ago}' where tenant_id=$1 and id=$2",
        params
      )
    end

    held = [UUID.dump!(fixture.episode.episode_id)]

    ended.("6 days")

    assert {:ok, %CleanupWorker.Result{episodes: 0, lag_ms: 0}} =
             CleanupWorker.run_once(connection, excluded_episode_ids: held)

    ended.("8 days")

    assert {:ok, %CleanupWorker.Result{episodes: 0, lag_ms: lag_ms}} =
             CleanupWorker.run_once(connection, excluded_episode_ids: held)

    assert_in_delta lag_ms, 24 * 60 * 60 * 1_000, 60_000

    assert {:ok, %CleanupWorker.Result{episodes: 1, lag_ms: 0}} =
             CleanupWorker.run_once(connection)
  end

  defp end_episode(episode) do
    {:ok, operation} = Operation.new("agent_card_retention_end", :tenant_end_episode, %{})
    {:ok, %{external_operation_id: id}} = Postgres.begin_internal_operation(episode, operation)

    {:ok, %{result: :applied}} =
      Postgres.finalize_operation(
        episode,
        id,
        {:applied, :episode_ended, %{"reason" => "tenant_recovery"}}
      )
  end

  # The lightweight seed fixture writes approximate byte budgets. Retention verifies exact replay
  # counters, so make the durable counter derivation explicit for this small fixture.
  defp reconcile_fixture_counters(connection, episode) do
    Postgrex.query!(
      connection,
      """
      update sync_episode_control control
      set participant_event_count = events.count,
          participant_event_bytes = events.bytes,
          lifecycle_event_count = 0,
          lifecycle_event_bytes = 0
      from (
        select count(*) as count, coalesce(sum(encoded_bytes), 0) as bytes
        from sync_control_events
        where tenant_id=$1 and episode_id=$2
      ) events
      where control.tenant_id=$1 and control.episode_id=$2
      """,
      [UUID.dump!(episode.tenant_id), UUID.dump!(episode.episode_id)]
    )
  end

  defp count(connection, episode, table) do
    [[count]] =
      Postgrex.query!(
        connection,
        "select count(*) from #{table} where tenant_id=$1 and episode_id=$2",
        [UUID.dump!(episode.tenant_id), UUID.dump!(episode.episode_id)]
      ).rows

    count
  end
end
