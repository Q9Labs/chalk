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
end
