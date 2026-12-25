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
end
