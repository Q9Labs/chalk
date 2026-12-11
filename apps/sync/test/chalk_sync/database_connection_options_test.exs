defmodule ChalkSync.DatabaseConnectionOptionsTest do
  use ExUnit.Case, async: true

  alias ChalkSync.Database

  test "every Sync connection names itself and ends transactions left idle" do
    {:ok, options} =
      Database.connection_options(
        "postgres://chalk:secret@db.internal:6543/chalk?sslmode=disable"
      )

    assert Keyword.fetch!(options, :parameters) == [
             application_name: "chalk-sync",
             idle_in_transaction_session_timeout: "60s"
           ]

    assert Keyword.fetch!(options, :port) == 6543
  end

  test "every Sync connection probes a dead peer within 60 s, set after connecting" do
    {:ok, options} =
      Database.connection_options(ChalkSync.SyncPostgres.database_url!())

    assert Database.keepalive_settings() == [
             {"tcp_keepalives_idle", "30"},
             {"tcp_keepalives_interval", "10"},
             {"tcp_keepalives_count", "3"}
           ]

    refute Keyword.has_key?(Keyword.fetch!(options, :parameters), :tcp_keepalives_idle)

    connection = start_supervised!({Postgrex, options})

    for {name, value} <- Database.keepalive_settings() do
      assert %{rows: [[shown]]} = Postgrex.query!(connection, "show #{name}", [])
      assert String.trim_trailing(shown, "s") == value
    end
  end
end
