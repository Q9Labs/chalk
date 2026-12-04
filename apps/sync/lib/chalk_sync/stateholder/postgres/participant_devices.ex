defmodule ChalkSync.Stateholder.Postgres.ParticipantDevices do
  @moduledoc false
  alias ChalkSync.Database
  alias ChalkSync.Stateholder.Postgres.Scope

  def list(episode) do
    Database.guard(
      fn ->
        case Postgrex.query(
               Database.connection(episode),
               """
               select p.id, p.generation, p.identity_id, device.device_type, device.device_kind,
                 (seat->>'admission_revision')::bigint, p.capabilities, coalesce(i.kind, 'user'),
                 coalesce((e.config_snapshot->'focus'->>'enabled')::boolean, false),
                 step.active_reason, step.transition_key,
                allowance.active, allowance.transition_key
               from sync_episode_control control
               join episodes e on e.tenant_id=control.tenant_id and e.space_id=control.space_id
                 and e.id=control.episode_id
               cross join lateral jsonb_array_elements(control.folded_state->'participants') seat
               join participants p on p.tenant_id=control.tenant_id and p.space_id=control.space_id
                 and p.episode_id=control.episode_id and p.id=(seat->>'participant_id')::uuid
               left join participant_device_hints device on device.tenant_id=p.tenant_id
                 and device.space_id=p.space_id and device.episode_id=p.episode_id
                 and device.participant_id=p.id and device.generation=p.generation
               left join identities i on i.tenant_id=p.tenant_id and i.id=p.identity_id
               left join lateral (
                 select
                   case when step.ended_at is null then step.reason end active_reason,
                   case
                     when step.id is null then 'none'
                     when step.ended_at is null then 'open:' || step.id::text
                     else 'closed:' || step.id::text
                   end transition_key
                 from episode_focus_step_aways step
                 where step.tenant_id=p.tenant_id and step.space_id=p.space_id
                   and step.episode_id=p.episode_id and step.participant_id=p.id
                 order by step.started_at desc limit 1
               ) step on true
               left join lateral (
                 select
                   (allowance.ended_at is null and allowance.ends_at > now()) active,
                   case
                     when allowance.id is null then 'none'
                     when allowance.ended_at is not null then 'closed:' || allowance.id::text
                     when allowance.ends_at <= now() then 'expired:' || allowance.id::text
                     else 'open:' || allowance.id::text
                   end transition_key
                 from episode_focus_allow_windows allowance
                 where allowance.tenant_id=p.tenant_id and allowance.space_id=p.space_id
                   and allowance.episode_id=p.episode_id
                 order by allowance.started_at desc limit 1
               ) allowance on true
               where control.tenant_id=$1 and control.space_id=$2 and control.episode_id=$3
                 and e.status='active' and control.folded_state->>'status'='active'
                 and p.status in ('active', 'leaving')
               order by p.id
               """,
               Scope.episode(episode),
               timeout: 1_000
             ) do
          {:ok, %{rows: rows}} ->
            {:ok,
             Enum.map(rows, fn [
                                 id,
                                 generation,
                                 identity_id,
                                 device_type,
                                 device_kind,
                                 revision,
                                 capabilities,
                                 identity_kind,
                                 focus_enabled,
                                 step_away_reason,
                                 step_away_key,
                                 allowed,
                                 allowance_key
                               ] ->
               %{
                 participant_id: Scope.nullable_uuid(id),
                 generation: generation,
                 identity_id: Scope.nullable_uuid(identity_id),
                 device_type: device_type,
                 device_kind: device_kind,
                 admission_revision: revision,
                 capabilities: capabilities || [],
                 identity_kind: identity_kind,
                 focus_enabled: focus_enabled,
                 step_away_reason: step_away_reason,
                 step_away_key: step_away_key || "none",
                 focus_allowed: allowed || false,
                 allowance_key: allowance_key || "none"
               }
             end)}

          {:error, _reason} ->
            {:retryable, :dependency_unavailable}
        end
      end,
      {:retryable, :dependency_unavailable}
    )
  end
end
