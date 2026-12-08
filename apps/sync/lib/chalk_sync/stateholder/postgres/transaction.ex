defmodule ChalkSync.Stateholder.Postgres.Transaction do
  @moduledoc false

  alias ChalkSync.Database
  alias ChalkSync.Database.TransactionSettings

  @transaction_timeout_ms TransactionSettings.transaction_timeout_ms()

  def run(episode, fun, options \\ []) do
    Postgrex.transaction(
      Database.connection(episode),
      fun,
      Keyword.put(options, :timeout, @transaction_timeout_ms)
    )
  end

  # TRIPWIRE(owner=sync, by=2027-02-13): the rollout row is an expand-and-contract gate. Once every environment
  # shows enforced=true, delete the rollout read in TransactionSettings.sql(:entry), the :compatibility entry ownership mode (JoinSeats.Admit,
  # Identity) and the sync_entry_rollout table with an API migration that keeps the previous release runnable.
  # One round trip. The settings query returns the synchronous_commit value Postgres now applies to
  # this transaction and, until this node has seen enforcement, the rollout row read under its share lock.
  # Enforcement has no off switch (the migration's Down never runs at runtime), so after one transaction
  # reads enforced=true every later one on this node skips the row and its lock.
  # Returns whether Sync entry ownership is enforced.
  @enforced_key {__MODULE__, :entry_enforced}

  def configure(connection) do
    if :persistent_term.get(@enforced_key, false) do
      %{rows: [[_writer, _lock_timeout, _statement_timeout, setting]]} =
        Postgrex.query!(connection, TransactionSettings.sql(:entry_enforced), [], timeout: 2_000)

      require_durable_commit(connection, setting)
      true
    else
      %{rows: [[_writer, _lock_timeout, _statement_timeout, setting, enforced]]} =
        Postgrex.query!(connection, TransactionSettings.sql(:entry), [], timeout: 2_000)

      require_durable_commit(connection, setting)
      if enforced, do: :persistent_term.put(@enforced_key, true)
      enforced
    end
  end

  @doc false
  # Tests that turn enforcement back off in the database also forget what this node saw.
  def forget_enforcement, do: :persistent_term.erase(@enforced_key)

  defp require_durable_commit(connection, setting) do
    unless durable_synchronous_commit?(setting) do
      Postgrex.rollback(connection, {:retryable, :dependency_unavailable})
    end
  end

  def durable_synchronous_commit?(setting), do: setting in ["on", "remote_apply"]
end
