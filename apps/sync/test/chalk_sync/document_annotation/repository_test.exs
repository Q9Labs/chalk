defmodule ChalkSync.DocumentAnnotation.RepositoryTest do
  use ChalkSync.WhiteboardV1.PostgresRepositoryCase, async: false

  alias ChalkSync.DocumentAnnotation.Repository
  alias ChalkSync.Presenting.Repository, as: Presenting
  alias ChalkSync.Presenting.RepositoryFixtures, as: Fixtures
  alias ChalkSync.ProtocolV1
  alias ChalkSync.ScreenAnnotation.Proof
  alias ChalkSync.Transport.Socket.DocumentAnnotation, as: Projection
  alias ChalkSync.UUID

  import ChalkSync.Presenting.RepositoryFixtures,
    only: [attachment: 1, cleanup_presenting: 2, frame: 2]

  setup %{connections: connections} do
    connection = hd(connections)

    fixture =
      ChalkSync.SyncPostgres.seed_episode(connection, 4, %{}, %{
        participants: [
          %{role: "owner"},
          %{role: "collaborator", capabilities: ["subscribe"]},
          %{role: "collaborator"},
          %{role: "collaborator"}
        ]
      })

    on_exit(fn ->
      cleanup_presenting(connection, fixture.episode)
      ChalkSync.SyncPostgres.cleanup(connection, fixture.episode)
    end)

    ctx = %{
      connection: connection,
      host: hd(fixture.identities),
      viewer: Enum.at(fixture.identities, 1),
      drawer: Enum.at(fixture.identities, 2),
      presenter: List.last(fixture.identities)
    }

    document = attachment(ctx)
    pages(ctx, document, [1, 2])
    assert {:ok, _} = Presenting.command(ctx.presenter, frame("present", document))
    {:ok, Map.put(ctx, :document, document)}
  end

  test "each page keeps its own marks, and a page with none has a stable empty layer", ctx do
    one = target(ctx.document, 1)
    two = target(ctx.document, 2)

    assert {:ok, _actor, empty, _now} = Repository.read(ctx.viewer, one)
    assert %{binding: %{"layer_id" => layer, "sharer_id" => presenter}, revision: 1} = empty
    assert presenter == ctx.presenter.participant_id
    assert %{"frame" => %{"width" => 1275, "height" => 1650}} = empty.binding

    assert {:ok, _actor, %{binding: %{"layer_id" => ^layer}}, _now} =
             Repository.read(ctx.host, one)

    mark = Proof.draft()
    commit = command(one, layer, 1, %{"kind" => "commit", "draft" => mark})
    assert {:ok, {:document_annotation, ^commit}} = ProtocolV1.decode(JSON.encode!(commit))

    assert {:ok, %{"layer_id" => ^layer, "revision" => 2}} =
             Repository.command(ctx.presenter, commit)

    # A retry of the same operation returns its receipt without a second mark.
    assert {:ok, %{"revision" => 2}} = Repository.command(ctx.presenter, commit)

    assert {:ok, _actor, page_two, _now} = Repository.read(ctx.viewer, two)
    refute page_two.binding["layer_id"] == layer
    assert page_two.marks == %{}

    assert {:ok, _actor, %{marks: marks, revision: 2}, _now} = Repository.read(ctx.viewer, one)
    assert Map.keys(marks) == [mark["mark_id"]]

    # Presenting rewrites its Document rows on each command; a page turn keeps the marks.
    turn = %{"kind" => "set_state", "document_id" => ctx.document, "page" => 2}
    assert {:ok, _} = Presenting.command(ctx.presenter, Fixtures.command(turn))
    assert {:ok, _actor, %{marks: ^marks, revision: 2}, _now} = Repository.read(ctx.viewer, one)
  end

  test "commands name the current layer of a page that is on the Stage", ctx do
    one = target(ctx.document, 1)
    {:ok, _actor, %{binding: %{"layer_id" => layer}}, _now} = Repository.read(ctx.host, one)
    commit = &%{"kind" => "commit", "draft" => &1}

    assert {:error, "stale_layer"} =
             Repository.command(
               ctx.host,
               command(one, UUID.generate(), 1, commit.(Proof.draft()))
             )

    assert {:error, "invalid_target"} =
             Repository.command(
               ctx.host,
               command(target(ctx.document, 3), layer, 1, commit.(Proof.draft()))
             )

    assert {:error, "invalid_target"} =
             Repository.command(
               ctx.host,
               command(target(UUID.generate(), 1), layer, 1, commit.(Proof.draft()))
             )

    assert {:error, "forbidden"} =
             Repository.command(ctx.viewer, command(one, layer, 1, commit.(Proof.draft())))

    # A rejected first command leaves no stored layer behind.
    assert {:ok, _actor, %{stored: false}, _now} = Repository.read(ctx.host, one)
  end

  test "the presenter moderates their Document, and the draw policy applies", ctx do
    one = target(ctx.document, 1)
    {:ok, _actor, %{binding: %{"layer_id" => layer}}, _now} = Repository.read(ctx.host, one)

    assert {:ok, %{"revision" => 2}} =
             Repository.command(
               ctx.host,
               command(one, layer, 1, %{"kind" => "commit", "draft" => Proof.draft()})
             )

    assert {:ok, %{"revision" => 3}} =
             Repository.command(
               ctx.presenter,
               command(one, layer, 1, %{"kind" => "clear", "scope" => %{"kind" => "all"}})
             )

    assert {:ok, _actor, %{marks: marks, fence: 2}, _now} = Repository.read(ctx.host, one)
    assert marks == %{}

    assert {:ok, _} =
             Repository.command(
               ctx.host,
               command(one, layer, 2, %{"kind" => "set_policy", "policy" => "hosts"})
             )

    # A policy change advances the page's fence, as for screens.
    assert {:error, "forbidden"} =
             Repository.command(
               ctx.presenter,
               command(one, layer, 3, %{"kind" => "commit", "draft" => Proof.draft()})
             )
  end

  test "allowing an Ask first request lets the person draw and settles the request", ctx do
    one = target(ctx.document, 1)
    {:ok, _actor, %{binding: %{"layer_id" => layer}}, _now} = Repository.read(ctx.host, one)
    policy = command(one, layer, 1, %{"kind" => "set_policy", "policy" => "picked"})
    assert {:ok, _} = Repository.command(ctx.host, policy)
    commit = command(one, layer, 2, %{"kind" => "commit", "draft" => Proof.draft()})
    assert {:error, "forbidden"} = Repository.command(ctx.drawer, commit)

    request = command(one, layer, 2, %{"kind" => "request_draw"})
    assert {:ok, _} = Repository.command(ctx.drawer, request)
    allow = %{"kind" => "decide_draw", "request_id" => request["operation_id"], "allow" => true}
    assert {:ok, _} = Repository.command(ctx.host, command(one, layer, 2, allow))

    assert {:ok, %{can_draw: true}, %{fence: 3, requests: requests}, _now} =
             Repository.read(ctx.drawer, one)

    assert requests == %{}
    commit = command(one, layer, 3, %{"kind" => "commit", "draft" => Proof.draft()})
    assert {:ok, _} = Repository.command(ctx.drawer, commit)
  end

  test "stopping the Document drops its marks, and presenting it again starts clean", ctx do
    one = target(ctx.document, 1)
    {:ok, _actor, %{binding: %{"layer_id" => layer}}, _now} = Repository.read(ctx.host, one)

    assert {:ok, _} =
             Repository.command(
               ctx.presenter,
               command(one, layer, 1, %{"kind" => "commit", "draft" => Proof.draft()})
             )

    assert {:ok, _} = Presenting.command(ctx.presenter, frame("stop", ctx.document))
    assert {:ok, _actor, nil, _now} = Repository.read(ctx.host, one)
    assert stored_layers(ctx) == 0

    Process.sleep(2)
    assert {:ok, _} = Presenting.command(ctx.presenter, frame("present", ctx.document))

    assert {:ok, _actor, %{binding: %{"layer_id" => fresh}, marks: marks}, _now} =
             Repository.read(ctx.host, one)

    refute fresh == layer
    assert marks == %{}
  end

  test "a socket follows the page it watches, and a late watcher gets the marks", ctx do
    one = target(ctx.document, 1)
    {:ok, _actor, %{binding: %{"layer_id" => layer}}, _now} = Repository.read(ctx.host, one)
    state = Projection.enter(projection(ctx.viewer))

    assert {:push, [{:text, wire}], state} = Projection.handle(watch(one), state)

    assert %{"target" => ^one, "state" => %{"revision" => 1, "access" => access}} =
             JSON.decode!(wire)

    refute access["can_draw"]

    mark = Proof.draft()

    assert {:ok, _} =
             Repository.command(
               ctx.host,
               command(one, layer, 1, %{"kind" => "commit", "draft" => mark})
             )

    assert {:push, [{:text, wire}], state} = Projection.info(:changed, state)

    assert %{"type" => "document_annotation_changed", "layer_id" => ^layer, "revision" => 2} =
             JSON.decode!(wire)

    assert {:push, [{:text, wire}], state} =
             Projection.handle(watch(target(ctx.document, 2)), state)

    assert %{"state" => %{"revision" => 1, "marks" => []}} = JSON.decode!(wire)

    assert {:push, [{:text, wire}], state} =
             Projection.handle(watch(target(ctx.document, 3)), state)

    assert %{"type" => "document_annotation_state", "state" => nil} = JSON.decode!(wire)
    Projection.leave(state)

    late = Projection.enter(projection(ctx.presenter))
    assert {:push, [{:text, wire}], late} = Projection.handle(watch(one), late)

    assert %{"state" => %{"revision" => 2, "marks" => [%{"draft" => %{"mark_id" => mark_id}}]}} =
             JSON.decode!(wire)

    assert mark_id == mark["mark_id"]
    Projection.leave(late)
  end

  test "a refused mark on a page is recorded as a Document refusal", ctx do
    one = target(ctx.document, 1)
    {:ok, _actor, %{binding: %{"layer_id" => layer}}, _now} = Repository.read(ctx.host, one)
    commit = %{"kind" => "commit", "draft" => Proof.draft()}

    assert {:push, [{:text, wire}], _state} =
             Projection.handle(command(one, layer, 1, commit), projection(ctx.viewer))

    assert %{"result" => %{"kind" => "rejected", "reason" => "forbidden"}} = JSON.decode!(wire)

    assert [
             %{
               "annotation_surface" => "document",
               "annotation_command" => "commit",
               "annotation_failure" => "forbidden",
               "layer_id" => ^layer
             }
           ] = Proof.rejections(ctx.connection, ctx.viewer)
  end

  defp projection(identity),
    do: %{
      phase: :live,
      document_annotation: true,
      identity: identity,
      document_annotation_target: nil,
      document_annotation_witness: nil,
      document_annotation_commands: [],
      observability: nil
    }

  defp watch(target), do: %{"type" => "document_annotation_watch", "target" => target}

  defp target(document, page), do: %{"document_id" => document, "page" => page}

  defp command(target, layer, fence, command) do
    %{
      "type" => "document_annotation_command",
      "operation_id" => Proof.operation_id(System.system_time(:millisecond)),
      "target" => target,
      "layer_id" => layer,
      "fence" => fence,
      "command" => command
    }
  end

  defp pages(ctx, document, pages) do
    for page <- pages do
      Postgrex.query!(
        ctx.connection,
        """
        insert into presenting_document_pages (tenant_id, space_id, document_id, page, width, height, status)
        values ($1, $2, $3, $4, 1275, 1650, 'pending')
        """,
        [
          UUID.dump!(ctx.host.episode.tenant_id),
          UUID.dump!(ctx.host.episode.space_id),
          UUID.dump!(document),
          page
        ]
      )
    end
  end

  defp stored_layers(ctx) do
    %{rows: [[count]]} =
      Postgrex.query!(
        ctx.connection,
        "select count(*) from sync_document_annotation_layers where tenant_id = $1 and episode_id = $2",
        [UUID.dump!(ctx.host.episode.tenant_id), UUID.dump!(ctx.host.episode.episode_id)]
      )

    count
  end
end
