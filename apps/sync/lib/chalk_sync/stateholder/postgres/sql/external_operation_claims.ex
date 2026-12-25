defmodule ChalkSync.Stateholder.Postgres.SQL.ExternalOperationClaims do
  @moduledoc false

  alias ChalkSync.Stateholder.OperationTable
  alias ChalkSync.Stateholder.Postgres.SQL.ExternalOperationColumns

  # A claim hides an operation from other nodes for this long. A page of provider
  # calls must finish inside it, or another node can claim and rerun the operation.
  @lease_seconds 60

  def lease_seconds, do: @lease_seconds

  @doc """
  How long a known failure of the given attempt waits.

  For half a minute the waits are at most 3 seconds, so an operation runs soon after an API restart.
  Then they double up to the claim lease, so that 100 attempts still last about 86 minutes.
  """
  def retry_seconds(attempt_count) when attempt_count in 1..11, do: min(attempt_count, 3)

  def retry_seconds(attempt_count) when attempt_count >= 12,
    do: min(3 * Integer.pow(2, attempt_count - 11), @lease_seconds)

  # Each claim below the 100th raises attempt_count, so the count proves that no other node has
  # claimed the operation since. This only ever brings the next attempt closer.
  def retry_operation_soon do
    """
    update sync_external_operations
    set next_attempt_at = now() + make_interval(secs => $6)
    where tenant_id = $1 and space_id = $2 and episode_id = $3
      and external_operation_id = $4
      and status = 'pending'
      and attempt_count = $5
      and next_attempt_at > now() + make_interval(secs => $6)
    """
  end

  def read_operation do
    """
    select #{ExternalOperationColumns.columns()}
    from sync_external_operations
    where tenant_id = $1 and space_id = $2 and episode_id = $3
      and external_operation_id = $4
    """
  end

  def claim_operations do
    claim_operations_where("operation_name <> 'role_transition_cleanup'")
  end

  def claim_local_operations do
    claim_operations_where("operation_name in (#{local_names()})")
  end

  def claim_provider_operations do
    claim_operations_where("""
    operation_name not in (#{local_names()}) and operation_name <> 'role_transition_cleanup'
    """)
  end

  defp local_names, do: stored_names_list(OperationTable.local_names())

  defp stored_names_list(names),
    do: Enum.map_join(names, ", ", &"'#{OperationTable.stored_name(&1)}'")

  defp claim_operations_where(operation_filter) do
    """
    with candidates as (
      select external_operation_id
      from sync_external_operations
      where status = 'pending'
        and next_attempt_at <= now()
        and #{operation_filter}
        and (
          (
            source is not null
            and not exists (
              select 1
              from sync_publication_grant_reservations reservation
              where reservation.tenant_id = sync_external_operations.tenant_id
                and reservation.episode_id = sync_external_operations.episode_id
                and reservation.participant_id = sync_external_operations.target_participant_id
                and reservation.participant_generation = sync_external_operations.target_participant_generation
                and reservation.source = sync_external_operations.source
                and reservation.status in ('pending', 'ambiguous')
                and reservation.expires_at > now()
            )
          )
          or (
            operation_name in ('remove_participant')
            and not exists (
              select 1
              from sync_publication_grant_reservations reservation
              where reservation.tenant_id = sync_external_operations.tenant_id
                and reservation.episode_id = sync_external_operations.episode_id
                and reservation.participant_id = sync_external_operations.target_participant_id
                and reservation.participant_generation = sync_external_operations.target_participant_generation
                and reservation.status in ('pending', 'ambiguous')
                and reservation.expires_at > now()
            )
          )
          or (
            operation_name in (#{stored_names_list(OperationTable.episode_end_names())})
            and not exists (
              select 1
              from sync_publication_grant_reservations reservation
              where reservation.tenant_id = sync_external_operations.tenant_id
                and reservation.episode_id = sync_external_operations.episode_id
                and reservation.status in ('pending', 'ambiguous')
                and reservation.expires_at > now()
            )
          )
          or (
            source is null
            and operation_name not in (
              'remove_participant',
              #{stored_names_list(OperationTable.episode_end_names())}
            )
          )
        )
      order by next_attempt_at, attempt_count, created_at, external_operation_id
      for update skip locked
      limit $1
    ), claimed as (
      update sync_external_operations operation
      set
        attempt_count = least(operation.attempt_count + 1, 100),
        next_attempt_at = now() + interval '#{@lease_seconds} seconds'
      from candidates
      where operation.external_operation_id = candidates.external_operation_id
      returning operation.*
    )
    select #{ExternalOperationColumns.columns("claimed")}
    from claimed
    order by next_attempt_at, attempt_count, created_at, external_operation_id
    """
  end
end
