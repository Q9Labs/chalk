defmodule ChalkSync.Stateholder.Postgres.HeadCheck do
  @moduledoc false

  alias ChalkSync.Database
  alias ChalkSync.Database.TransactionSettings
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.Stateholder.Postgres.Scope
  alias ChalkSync.Stateholder.Postgres.SQL.Recovery, as: SQL
  alias ChalkSync.Stateholder.Recovery

  # Only an active Episode whose head is exactly the cursor is unchanged. Everything else, also a missing Episode,
  # takes the full read.
  def unchanged(%EpisodeKey{} = episode, cursor) do
    params =
      Scope.episode(episode) ++ [cursor.revision, cursor.state_schema_version, cursor.digest]

    Database.guard(
      fn ->
        case Postgrex.query(Database.connection(episode), SQL.head_unchanged(), params,
               timeout: TransactionSettings.transaction_timeout_ms()
             ) do
          {:ok, %{rows: [[true]]}} ->
            head = Map.take(cursor, [:revision, :state_schema_version, :digest])
            {:ok, %Recovery{mode: :up_to_date, head: head, snapshot: nil, events: []}}

          {:ok, %{rows: [[false]]}} ->
            :changed

          {:error, _reason} ->
            {:retryable, :dependency_unavailable}
        end
      end,
      {:retryable, :dependency_unavailable}
    )
  end
end
