defmodule ChalkSync.Stateholder.RecoverUnchangedPostgresTest do
  # A Coordinator asks for its own head every few seconds and after every reconnect.
  use ExUnit.Case, async: false

  alias ChalkSync.Episodes.Reducer
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.UUID

  @database_url System.get_env("CHALK_SYNC_TEST_DATABASE_URL") ||
                  System.get_env("CHALK_DATABASE_URL")

  setup do
    previous = Application.get_env(:chalk_sync, :database_connections)
    connections = SyncPostgres.start_connections(@database_url)
    Enum.each(connections, &Process.unlink/1)
    connection = hd(connections)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))
    fixture = SyncPostgres.seed_pending_join(connection)

    on_exit(fn ->
      SyncPostgres.cleanup(connection, fixture.episode)
      SyncPostgres.restore_env(:database_connections, previous)
      Enum.each(connections, &TestProcess.stop/1)
    end)

    {:ok, _decision} =
      Postgres.apply_lifecycle_intent(fixture.episode, fixture.lifecycle_intent_id)

    {:ok, %{head: head}} = Postgres.recover_episode(fixture.episode, nil)
    %{connection: connection, episode: fixture.episode, head: head}
  end

  test "an unchanged head is answered without reading the state", context do
    # The full read refuses a state it cannot load, so an answer shows that nobody read it.
    update(
      context,
      "update sync_episode_control set folded_state = '{}'::jsonb where episode_id = $1"
    )

    assert {:error, _reason} = Postgres.recover_episode(context.episode, nil)

    assert {:ok, %{mode: :up_to_date, head: head, snapshot: nil, events: []}} =
             Postgres.recover_episode(context.episode, context.head)

    assert head == context.head
  end

  test "a head that is behind replays, and one with another digest gets a snapshot", context do
    start = context.episode.episode_id |> Reducer.new() |> Reducer.digest()
    behind = %{context.head | revision: 0, digest: start}

    assert {:ok, %{mode: :replay, replay_cursor: 0, head: head}} =
             Postgres.recover_episode(context.episode, behind)

    assert head == context.head

    assert {:ok, %{mode: :snapshot}} =
             Postgres.recover_episode(context.episode, %{context.head | digest: <<0::256>>})
  end

  test "an ended Episode is terminal at the same head", context do
    update(context, "update episodes set status = 'ended', ended_at = now() where id = $1")

    assert {:ok, %{mode: :terminal, head: head}} =
             Postgres.recover_episode(context.episode, context.head)

    assert head == context.head
  end

  test "a missing Episode is still reported", context do
    missing = %{context.episode | episode_id: UUID.generate()}
    assert {:error, :episode_not_found} = Postgres.recover_episode(missing, context.head)
  end

  defp update(%{connection: connection, episode: episode}, sql),
    do: %{num_rows: 1} = Postgrex.query!(connection, sql, [UUID.dump!(episode.episode_id)])
end
