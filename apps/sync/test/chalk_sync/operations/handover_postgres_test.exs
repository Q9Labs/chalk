defmodule ChalkSync.Operations.HandoverPostgresTest do
  use ExUnit.Case, async: false

  alias ChalkSync.Operations.Handover
  alias ChalkSync.Operations.Handover.Notice
  alias ChalkSync.Stateholder.EpisodeKey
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
  end

  setup do
    {:ok, options} = ChalkSync.Database.listener_options(@database_url)
    {:ok, listener} = Postgrex.Notifications.start_link(options)
    Postgrex.Notifications.listen!(listener, Notice.channel())
    forget()
    on_exit(&forget/0)
  end

  test "the Sync that takes over names its Episodes, those it has and those that come" do
    here = serve(episode())
    assert :ok = Notice.arrived(episode())
    refute_receive {:notification, _pid, _ref, _channel, _payload}, 200

    assert :ok = Handover.heard("leaving")
    assert_said(here)

    comes = episode()
    assert :ok = Notice.arrived(comes)
    assert_said(comes)
  end

  test "a stopping Sync lets go of an Episode at once when somebody is at the other Sync" do
    here = serve(episode())
    assert :ok = Handover.heard(here)
    refute_receive :drain, 50

    assert :ok = Handover.leave()
    assert_receive {:notification, _pid, _ref, _channel, "leaving"}, 5_000
    assert :ok = Handover.heard("leaving")
    assert :ok = Handover.heard(episode())
    refute_receive :drain, 50

    assert :ok = Handover.heard(here)
    assert_receive :drain, 1_000
  end

  # Stands where a Coordinator does.
  defp serve(episode) do
    {:ok, _owner} =
      Registry.register(ChalkSync.Episodes.Registry, EpisodeKey.authority_key(episode), episode)

    episode
  end

  defp assert_said(episode) do
    said = "#{episode.tenant_id}:#{episode.space_id}:#{episode.episode_id}"
    assert_receive {:notification, _pid, _ref, _channel, ^said}, 5_000
  end

  defp episode do
    %EpisodeKey{
      tenant_id: UUID.generate(),
      space_id: UUID.generate(),
      episode_id: UUID.generate()
    }
  end

  defp forget do
    :persistent_term.erase({Handover, :leaving})
    :persistent_term.erase({Notice, :neighbour_leaves_until})
  end
end
