defmodule ChalkSync.Stateholder.StartEpisodePostgresTest do
  @moduledoc """
  `start_episode` is on the wire but reserved: a join starts an Episode. Whoever sends it to a live
  Episode, with or without the `startEpisode` capability, gets a refusal they can read.
  """
  use ExUnit.Case, async: false

  alias ChalkSync.Stateholder.Operation
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess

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

  test "starting a live Episode is refused as invalid_state, also on a resend", %{
    connection: connection
  } do
    fixture = SyncPostgres.seed_episode(connection, 2)
    on_exit(fn -> SyncPostgres.cleanup(connection, fixture.episode) end)

    for identity <- fixture.identities do
      {:ok, operation} = Operation.new("start-live-episode-01", :start_episode, %{})

      assert {:ok, %{result: :rejected, reason: :invalid_state}} =
               Postgres.begin_operation(identity, operation)

      assert {:ok, %{result: :rejected, reason: :invalid_state}} =
               Postgres.begin_operation(identity, operation)
    end
  end
end
