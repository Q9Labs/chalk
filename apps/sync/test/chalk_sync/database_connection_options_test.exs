defmodule ChalkSync.DatabaseConnectionOptionsTest do
  use ExUnit.Case, async: true

  alias ChalkSync.Database

  test "every Sync connection names itself, ends transactions left idle and probes a dead peer within 60 s" do
    {:ok, options} =
      Database.connection_options(
        "postgres://chalk:secret@db.internal:6543/chalk?sslmode=disable"
      )

    assert Keyword.fetch!(options, :parameters) == [
             application_name: "chalk-sync",
             idle_in_transaction_session_timeout: "60s",
             tcp_keepalives_idle: "30",
             tcp_keepalives_interval: "10",
             tcp_keepalives_count: "3"
           ]

    assert Keyword.fetch!(options, :port) == 6543
  end
end
