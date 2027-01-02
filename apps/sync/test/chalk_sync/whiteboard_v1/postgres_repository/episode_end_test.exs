defmodule ChalkSync.WhiteboardV1.PostgresRepositoryEpisodeEndTest do
  @moduledoc """
  Ending a call locks the Episode and then everybody in it, while people draw.
  """
  use ExUnit.Case, async: false

  alias ChalkSync.Stateholder.Operation
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.UUID
  alias ChalkSync.WhiteboardV1.PostgresRepository
  alias ChalkSync.WhiteboardV1.PostgresRepositoryCase

  @people 20
  @rounds 50

  setup_all do
    previous = Application.get_env(:chalk_sync, :database_connections)
    connections = SyncPostgres.start_connections(SyncPostgres.database_url!(), @people + 1)

    # Every person draws on a connection of their own, and the end has the first one.
    Application.put_env(:chalk_sync, :database_connections, fn _episode, _offset ->
      Enum.at(connections, Process.get(:test_connection, 0))
    end)

    on_exit(fn ->
      SyncPostgres.restore_env(:database_connections, previous)
      Enum.each(connections, &TestProcess.stop/1)
    end)

    {:ok, connection: hd(connections)}
  end

  @tag timeout: 180_000
  test "a call ends at the first try while everybody draws", %{connection: connection} do
    results = for round <- 1..@rounds, do: end_while_drawing(connection, round)

    assert results |> Enum.map(&elem(&1, 0)) |> Enum.frequencies() == %{ok: @rounds}

    # Nobody loses a stroke to a lock either: drawing stops because the call is over.
    assert results |> Enum.flat_map(&elem(&1, 1)) |> Enum.uniq() == [{:error, :permission_denied}]
  end

  defp end_while_drawing(connection, round) do
    fixture =
      SyncPostgres.seed_episode(connection, @people, %{}, %{
        participants: List.duplicate(%{role: "owner"}, @people)
      })

    {:ok, %{scene_id: scene_id}} = PostgresRepository.connect(hd(fixture.identities))

    drawers =
      for {identity, index} <- Enum.with_index(fixture.identities, 1) do
        Task.async(fn ->
          Process.put(:test_connection, index)
          draw_until_refused(identity, scene_id, 1)
        end)
      end

    # The end lands at a different moment of the drawing every round.
    Process.sleep(100 + rem(round * 7, 50))
    ended = elem(end_episode(fixture.episode), 0)
    if ended != :ok, do: force_end(connection, fixture.episode)
    refusals = Task.await_many(drawers, 20_000)
    PostgresRepositoryCase.cleanup_whiteboard(connection, fixture.episode)
    SyncPostgres.cleanup(connection, fixture.episode)
    {ended, refusals}
  end

  # New elements only: their foreign key is what makes a write lock the Episode.
  defp draw_until_refused(identity, scene_id, number) do
    id = "#{identity.participant_id}-#{number}"

    case PostgresRepository.commit_update(identity, %{
           operation_id: "draw-#{id}",
           scene_id: scene_id,
           elements: [PostgresRepositoryCase.element(id, 1, 1)]
         }) do
      {:ok, _commit} -> draw_until_refused(identity, scene_id, number + 1)
      refused -> refused
    end
  end

  defp end_episode(episode) do
    {:ok, operation} =
      Operation.new("end_while_drawing_" <> UUID.generate(), :tenant_end_episode, %{})

    Postgres.begin_internal_operation(episode, operation)
  end

  # Stops the drawing after an end that failed, so the round can be cleaned up and counted.
  defp force_end(connection, episode) do
    Postgrex.query!(connection, "update episodes set status = 'ending' where id = $1", [
      UUID.dump!(episode.episode_id)
    ])
  end
end
