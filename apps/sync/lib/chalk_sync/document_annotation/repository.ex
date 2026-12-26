defmodule ChalkSync.DocumentAnnotation.Repository do
  @moduledoc """
  Marks on the pages of presented Documents.

  Each page has its own layer, keyed by the Document's presentation and the page,
  so marks stay with their page when the presenter turns away and come back with
  it. A page has no row until its first mark: until then every reader sees the
  same empty layer, with an ID derived from the presentation and the page. The
  presenter moderates like a screen sharer; who may draw follows the whiteboard
  draw policy, exactly as for screen annotation.
  """

  alias ChalkSync.Database
  alias ChalkSync.DocumentAnnotation.SQL
  alias ChalkSync.ScreenAnnotation.{Authority, Layer, Mutation, Protocol}
  alias ChalkSync.UUID
  alias ChalkSync.WhiteboardV1.PostgresRepository.Store

  @doc "The actor and the page's layer. The layer is nil when the page is not on the Stage."
  def read(identity, target),
    do: read(Database.connection(identity.episode), identity, target)

  def command(identity, %{"target" => target} = frame) do
    Store.transaction(identity, fn connection ->
      params = Store.context(identity)
      document = Store.uuid(target["document_id"])

      # The same order as screen annotation and the Presenting lifecycle triggers:
      # Episode, participant and draw policy, then the Document, then its page.
      with %{rows: [["active"]]} <- Postgrex.query!(connection, SQL.lock_episode(), params),
           {:ok, _authority, _scene} <- Store.locked_scene(connection, identity) do
        Postgrex.query!(connection, SQL.lock_document(), params ++ [document])
        Postgrex.query!(connection, SQL.lock_layer(), params ++ [document, target["page"]])
        commit(connection, identity, frame)
      else
        _ -> {:error, "not_active"}
      end
    end)
  end

  @doc "A page's layer ID before its first mark: stable for one presentation of the Document."
  def layer_id(document_id, started_at_ms, page) do
    <<high::48, _version::4, middle::12, _variant::2, low::62, _rest::binary>> =
      :crypto.hash(
        :sha,
        "chalk.document_annotation.v1:#{document_id}:#{started_at_ms}:#{page}"
      )

    UUID.load!(<<high::48, 5::4, middle::12, 2::2, low::62>>)
  end

  defp commit(connection, identity, frame) do
    with {:ok, actor, layer, now} <- read(connection, identity, frame["target"]),
         {:ok, expires} <- Protocol.operation_time(frame, now),
         :ok <- current(layer, frame) do
      actor = Map.put(actor, :operation_id, frame["operation_id"])
      layer = stored(connection, identity, layer)

      surface = %{
        sql: SQL,
        update: &update_layer(&1, identity, &2),
        reread: &reread(&1, identity, frame["target"])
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
  end

  defp current(nil, _frame), do: {:error, "invalid_target"}
  defp current(%{binding: %{"layer_id" => id}}, %{"layer_id" => id}), do: :ok
  defp current(_layer, _frame), do: {:error, "stale_layer"}

  # The first command on a page stores its empty layer. A rejected command rolls it back.
  defp stored(_connection, _identity, %{stored: true} = layer), do: layer

  defp stored(connection, identity, %{binding: binding} = layer) do
    Postgrex.query!(
      connection,
      SQL.create_layer(),
      Store.context(identity) ++
        [Store.uuid(binding["document_id"]), binding["page"], Store.uuid(binding["layer_id"])],
      log: nil
    )

    %{layer | stored: true}
  end

  defp update_layer(connection, identity, next) do
    Postgrex.query!(
      connection,
      SQL.update_layer(),
      Store.context(identity) ++
        [
          Store.uuid(next.binding["document_id"]),
          next.binding["page"],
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

  defp reread(connection, identity, target) do
    case read(connection, identity, target) do
      {:ok, _actor, %{} = layer, _now} -> {:ok, layer}
      _ -> {:error, "stale_layer"}
    end
  end

  defp read(connection, identity, %{"document_id" => document, "page" => page} = target) do
    params =
      Store.context(identity) ++
        [
          Store.uuid(identity.participant_id),
          identity.participant_generation,
          Store.uuid(document),
          page
        ]

    case Postgrex.query(connection, SQL.read(), params, Database.projection_read()) do
      {:ok, %{rows: [row]}} -> decode(row, identity, target)
      {:ok, %{rows: []}} -> {:error, "not_active"}
      {:error, _reason} -> {:retryable, :storage_unavailable}
    end
  end

  defp decode([name, capabilities, draw?, policy, explicit | row], identity, target) do
    [presenter, started_at_ms, width, height | stored] = row
    now = List.last(stored)
    actor = Authority.actor(identity, [name, capabilities, draw?, policy, explicit])
    {:ok, actor, page_layer(target, presenter, started_at_ms, {width, height}, stored), now}
  end

  # A page not on the Stage, or not rendered yet, has no layer.
  defp page_layer(_target, nil, _started_at_ms, _frame, _stored), do: nil
  defp page_layer(_target, _presenter, _started_at_ms, {nil, _height}, _stored), do: nil

  defp page_layer(target, presenter, started_at_ms, {width, height}, stored) do
    %{"document_id" => document, "page" => page} = target
    [id, revision, fence, paused, marks, requests, history, last_change, now] = stored

    Layer.prune(
      %{
        binding: %{
          "layer_id" => id || layer_id(document, started_at_ms, page),
          "document_id" => document,
          "page" => page,
          "sharer_id" => presenter,
          "frame" => %{"width" => width, "height" => height}
        },
        stored: not is_nil(id),
        revision: revision || 1,
        fence: fence || 1,
        paused: paused || false,
        marks: marks || %{},
        requests: requests || %{},
        history: history || %{},
        last_change: last_change
      },
      now
    )
  end
end
