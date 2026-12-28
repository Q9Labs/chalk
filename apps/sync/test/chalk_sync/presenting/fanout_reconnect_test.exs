defmodule ChalkSync.Presenting.FanoutReconnectTest do
  use ExUnit.Case, async: false

  alias ChalkSync.Presenting.Fanout
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.SyncPostgres
  alias ChalkSync.UUID

  @database_url System.get_env("CHALK_SYNC_TEST_DATABASE_URL") ||
                  System.get_env("CHALK_DATABASE_URL")

  # A NOTIFY sent while LISTEN is down is lost. Every LISTEN that succeeds therefore wakes each presenting
  # socket on the node once, so a socket never waits for its slow poll to see a change made in that gap.
  @tag skip: is_nil(@database_url) && "needs CHALK_SYNC_TEST_DATABASE_URL"
  test "establishing LISTEN wakes every presenting socket on the node" do
    key = %EpisodeKey{
      tenant_id: UUID.generate(),
      space_id: UUID.generate(),
      episode_id: UUID.generate()
    }

    Fanout.join(key)
    on_exit(fn -> Fanout.leave(key) end)

    start_supervised!({Fanout, name: :presenting_fanout_reconnect_test})
    refute_receive :presenting_changed, 100
    start_supervised!(SyncPostgres.listener(@database_url))
    assert_receive :presenting_changed, 5_000
  end
end
