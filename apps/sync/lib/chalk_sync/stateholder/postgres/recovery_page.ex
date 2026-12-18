defmodule ChalkSync.Stateholder.Postgres.RecoveryPage do
  @moduledoc "Reads the stored control events after one revision through another, for paged replay."

  alias ChalkSync.Database
  alias ChalkSync.Database.TransactionSettings
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.Stateholder.Postgres.Control
  alias ChalkSync.Stateholder.Postgres.ParticipantDetails
  alias ChalkSync.Stateholder.Postgres.Scope
  alias ChalkSync.Stateholder.Postgres.SQL.Recovery, as: SQL

  @transaction_timeout_ms TransactionSettings.transaction_timeout_ms()

  def page(%EpisodeKey{} = episode, after_revision, through_revision) do
    Database.guard(
      fn ->
        params = [
          Scope.uuid(episode.tenant_id),
          Scope.uuid(episode.episode_id),
          after_revision,
          through_revision
        ]

        case Postgrex.query(
               Database.connection(episode),
               SQL.read_recovery_page(),
               params,
               timeout: @transaction_timeout_ms
             ) do
          {:ok, %{rows: rows}} ->
            ParticipantDetails.overlay_page(
              Database.connection(episode),
              episode,
              Enum.map(rows, &Control.event_from_row/1)
            )

          {:error, _reason} ->
            {:retryable, :dependency_unavailable}
        end
      end,
      {:retryable, :dependency_unavailable}
    )
  end
end
