defmodule ChalkSync.ScreenAnnotation.Repository do
  @moduledoc "Transactional publication, generation, draw-policy and fence authority for screen annotations."

  alias ChalkSync.Database
  alias ChalkSync.Observability
  alias ChalkSync.ScreenAnnotation.{Attachment, Authority, Layer, Mutation, Protocol, SQL}
  alias ChalkSync.UUID
  alias ChalkSync.WhiteboardV1.PostgresRepository.Store

  @doc """
  What this participant may see and draw on the shared screen. It is `:empty` when nobody
  shares a screen and no layer is stored, even one its share no longer matches.
  """
  def read(identity) do
    case Authority.read(Database.connection(identity.episode), identity) do
      {:ok, _actor, nil, nil, now} ->
        {:empty, now}

      {:ok, actor, share, layer, now} ->
        {:ok, actor, Authority.valid_layer(layer, share, now), now, share}

      failure ->
        failure
    end
  end

  def closed_reason(identity) do
    connection = Database.connection(identity.episode)

    params = Store.context(identity)

    case Postgrex.query(connection, SQL.episode_status(), params, Database.projection_read()) do
      {:ok, %{rows: [["ended"]]}} -> "episode_ended"
      _ -> "share_ended"
    end
  end

  def command(identity, frame, context \\ nil, attachment \\ nil) do
    Store.transaction(identity, fn connection ->
      params = Store.context(identity)

      with %{rows: [["active"]]} <- Postgrex.query!(connection, SQL.lock_episode(), params),
           {:ok, _authority, _scene} <- Store.locked_scene(connection, identity) do
        Postgrex.query!(connection, SQL.lock_publication_head(), params)
        Postgrex.query!(connection, SQL.lock_lease(), params)
        Postgrex.query!(connection, SQL.lock_layer(), params)
        commit(connection, identity, frame, context, attachment)
      else
        _ -> {:error, "not_active"}
      end
    end)
  end

  defp commit(connection, identity, frame, context, attachment) do
    with {:ok, actor, share, stored, now} <- Authority.read(connection, identity),
         {:ok, expires} <- Protocol.operation_time(frame, now),
         layer = Authority.valid_layer(stored, share, now),
         :ok <- authorize_attachment(layer, attachment, frame["command"], now) do
      actor = Map.put(actor, :operation_id, frame["operation_id"])

      case frame["command"] do
        %{"kind" => "bind"} = bind ->
          bind(
            connection,
            identity,
            %{share: share, layer: layer, stored: stored, context: context},
            actor,
            bind
          )

        _command ->
          mutate(connection, identity, layer, actor, frame, now, expires)
      end
    end
  end

  defp authorize_attachment(_layer, nil, _command, _now), do: :ok

  defp authorize_attachment(layer, attachment, command, now) do
    if Attachment.matches?(layer, attachment, now) and Attachment.allowed_command?(command),
      do: :ok,
      else: {:error, "forbidden"}
  end

  defp bind(connection, identity, state, actor, bind) do
    with %{owner: owner, generation: generation, publication: publication} <- state.share,
         true <-
           owner == actor.id and generation == actor.generation and
             publication == bind["publication_id"] do
      store_binding(connection, identity, state, actor, bind)
    else
      _ -> {:error, "invalid_target"}
    end
  end

  defp store_binding(_connection, _identity, %{layer: %{} = layer}, _actor, _bind),
    do: {:ok, accepted(layer)}

  defp store_binding(connection, identity, state, actor, bind) do
    params = Store.context(identity)
    id = UUID.generate()
    trace = Observability.observed_operation_context(state.context)

    if state.stored, do: Postgrex.query!(connection, SQL.delete_layer(), params, log: nil)

    Postgrex.query!(
      connection,
      SQL.create_layer(),
      params ++
        [
          Store.uuid(id),
          state.share.publication,
          Store.uuid(actor.id),
          actor.generation,
          bind["frame"],
          bind["burned_in"] == true,
          trace.producing_trace_id,
          trace.producing_span_id
        ],
      log: nil
    )

    {:ok, %{"kind" => "accepted", "layer_id" => id, "revision" => 1}}
  end

  defp mutate(
         connection,
         identity,
         %{binding: %{"layer_id" => id}} = layer,
         actor,
         %{"layer_id" => id} = frame,
         now,
         expires
       ) do
    surface = %{
      sql: SQL,
      update: &update_layer(&1, identity, &2),
      reread: &after_access_write(&1, identity)
    }

    Mutation.run(
      connection,
      identity,
      layer,
      actor,
      frame,
      %{now: now, expires: expires},
      surface
    )
  end

  defp mutate(_connection, _identity, _layer, _actor, _frame, _now, _expires),
    do: {:error, "stale_layer"}

  defp update_layer(connection, identity, next) do
    Postgrex.query!(
      connection,
      SQL.update_layer(),
      Store.context(identity) ++
        [
          next.revision,
          next.fence,
          next.paused,
          next.marks,
          next.requests,
          next.history,
          next.last_change,
          Layer.next_expiry(next)
        ],
      log: nil
    )
  end

  defp after_access_write(connection, identity) do
    with {:ok, _actor, share, layer, now} <- Authority.read(connection, identity),
         %{} = layer <- Authority.valid_layer(layer, share, now),
         do: {:ok, layer},
         else: (_ -> {:error, "stale_layer"})
  end

  defp accepted(layer), do: Mutation.accepted(layer)
end
