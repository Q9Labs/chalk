defmodule ChalkSync.Stateholder.Postgres.ExternalOperationClaims do
  @moduledoc false

  alias ChalkSync.Database
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.Stateholder.Postgres.ExternalOperationRecord
  alias ChalkSync.Stateholder.Postgres.Scope
  alias ChalkSync.Stateholder.Postgres.SQL.ExternalOperationClaims, as: SQL
  alias ChalkSync.UUID

  def claim_operations(connection, limit),
    do: claim_operation_rows(connection, SQL.claim_operations(), limit)

  def claim_local_operations(connection, limit),
    do: claim_operation_rows(connection, SQL.claim_local_operations(), limit)

  def claim_provider_operations(connection, limit),
    do: claim_operation_rows(connection, SQL.claim_provider_operations(), limit)

  defp claim_operation_rows(connection, query, limit) do
    %{rows: rows} = Postgrex.query!(connection, query, [limit], timeout: 2_000)

    Enum.map(rows, fn row ->
      operation = ExternalOperationRecord.from_row(row)

      {%EpisodeKey{
         tenant_id: UUID.load!(Enum.at(row, 0)),
         space_id: UUID.load!(Enum.at(row, 1)),
         episode_id: UUID.load!(Enum.at(row, 2))
       }, operation}
    end)
  end

  def retry_operation_soon(connection, %EpisodeKey{} = episode, operation) do
    seconds = SQL.retry_seconds(operation.attempt_count)

    params =
      Scope.episode(episode) ++
        [UUID.dump!(operation.external_operation_id), operation.attempt_count, seconds]

    Postgrex.query!(connection, SQL.retry_operation_soon(), params, timeout: 2_000)
    seconds
  end

  def read_operation(%EpisodeKey{} = episode, external_operation_id)
      when is_binary(external_operation_id) do
    case UUID.dump(external_operation_id) do
      {:ok, id} -> read_operation_row(episode, id)
      :error -> :not_found
    end
  catch
    :exit, _reason -> {:retryable, :decision_unavailable}
  end

  defp read_operation_row(episode, id) do
    case Postgrex.query(
           Database.alternate_connection(episode),
           SQL.read_operation(),
           Scope.episode(episode) ++ [id],
           timeout: 1_000
         ) do
      {:ok, %{rows: [row]}} -> {:ok, ExternalOperationRecord.from_row(row)}
      {:ok, %{rows: []}} -> :not_found
      {:error, _reason} -> {:retryable, :decision_unavailable}
    end
  end
end
