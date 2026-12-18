defmodule ChalkSync.ScreenAnnotation.Mutation do
  @moduledoc """
  The receipt, fence, capacity and draw-access steps of one annotation command,
  shared by screen layers and Document page layers.

  The caller holds the layer lock and passes a surface: its receipt statements
  (`sql`), how to persist a transitioned layer (`update`), and how to re-read the
  layer after a draw-access write (`reread`).
  """

  alias ChalkSync.Contract.GeneratedScreenAnnotationV1, as: Schema
  alias ChalkSync.ScreenAnnotation.{Layer, Protocol}
  alias ChalkSync.WhiteboardV1.PostgresRepository.{Mutations, Store}
  alias ChalkSync.WhiteboardV1.SQL, as: WhiteboardSQL

  @limits Schema.limits()
  # Receipts live for five minutes, so this is 5 commands a second sustained. Each handwritten digit, sign or dot
  # is its own commit: a tutor working equations on a page makes 50 to 100 a minute, which 240 (0.8 a second)
  # refused after three or four minutes.
  @max_actor_receipts 1_500

  def run(connection, identity, layer, actor, frame, op, surface) do
    id = layer.binding["layer_id"]
    {:ok, operation_bytes} = Protocol.operation_bytes(frame["operation_id"])
    key = [Store.uuid(id), Store.uuid(actor.id), actor.generation, operation_bytes]
    fingerprint = Store.fingerprint(Map.take(frame, ["layer_id", "fence", "command", "target"]))

    case Postgrex.query!(connection, surface.sql.receipt(), key, log: nil).rows do
      [[^fingerprint, revision]] ->
        {:ok, %{"kind" => "accepted", "layer_id" => id, "revision" => revision}}

      [[_different, _revision]] ->
        {:error, "operation_id_conflict"}

      [] ->
        write(connection, identity, layer, actor, frame["command"], surface, %{
          key: key,
          fingerprint: fingerprint,
          fence: frame["fence"],
          now: op.now,
          expires: op.expires
        })
    end
  end

  def accepted(layer),
    do: %{
      "kind" => "accepted",
      "layer_id" => layer.binding["layer_id"],
      "revision" => layer.revision
    }

  defp write(connection, identity, layer, actor, command, surface, op) do
    with true <- op.fence == layer.fence,
         :ok <- receipt_capacity(connection, op.key, command, actor, layer, op.now, surface.sql),
         {:ok, next} <- transition(connection, identity, layer, command, actor, op.now, surface) do
      Postgrex.query!(
        connection,
        surface.sql.store_receipt(),
        op.key ++ [op.fingerprint, next.revision, op.expires],
        log: nil
      )

      {:ok, accepted(next)}
    else
      false -> {:error, "stale_fence"}
      failure -> failure
    end
  end

  defp receipt_capacity(
         connection,
         [layer_id, actor_id, generation, _operation],
         command,
         actor,
         layer,
         now,
         sql
       ) do
    Postgrex.query!(connection, sql.purge_receipts(), [layer_id, now], log: nil)

    [[total, from_actor]] =
      Postgrex.query!(connection, sql.receipt_count(), [layer_id, actor_id, generation], log: nil).rows

    max = @limits["operationReceiptsPerLayer"]

    moderation =
      (actor.manager or actor.id == layer.binding["sharer_id"]) and
        command["kind"] in ~w(clear pause erase set_policy set_draw_permission decide_draw)

    cond do
      total >= max -> {:error, "capacity"}
      moderation -> :ok
      from_actor >= @max_actor_receipts -> {:error, "rate_limited"}
      total >= max - @limits["moderationReceiptReserve"] -> {:error, "rate_limited"}
      true -> :ok
    end
  end

  defp transition(connection, identity, layer, command, actor, now, surface) do
    case Layer.apply(layer, command, actor, now) do
      {:ok, ^layer} ->
        {:ok, layer}

      {:ok, next} ->
        if fits?(next, actor) do
          surface.update.(connection, next)
          {:ok, next}
        else
          {:error, "capacity"}
        end

      {:grant, participant_id, allow} ->
        with :ok <- validate_grant(actor.draw_policy),
             :ok <-
               Mutations.store_permission(connection, identity, actor.draw_policy, %{
                 participant_id: participant_id,
                 can_draw: allow
               }),
             :ok <- Store.notify_access(connection, identity) do
          surface.reread.(connection)
        end

      {:policy, policy} ->
        store_policy(connection, identity, layer, actor, policy, surface)

      failure ->
        failure
    end
  end

  defp store_policy(_connection, _identity, layer, %{draw_policy: policy}, policy, _surface),
    do: {:ok, layer}

  defp store_policy(connection, identity, _layer, actor, policy, surface) do
    Postgrex.query!(
      connection,
      WhiteboardSQL.upsert_draw_policy(),
      Store.context(identity) ++ [policy, Store.uuid(actor.id)],
      log: nil
    )

    with :ok <- Store.notify_access(connection, identity),
         do: surface.reread.(connection)
  end

  defp validate_grant("hosts"), do: {:error, "forbidden"}
  defp validate_grant(_policy), do: :ok

  defp fits?(layer, actor) do
    # Leave room for recipient-specific access, timestamps and correlation.
    state = Layer.snapshot(layer, %{actor | manager: true})

    byte_size(JSON.encode!(state)) <= @limits["stateBytes"] - 2048 and
      byte_size(JSON.encode!(layer.history)) <= @limits["stateBytes"]
  end
end
