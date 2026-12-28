defmodule ChalkSync.Transport.StuckProjectionReadsTest do
  @moduledoc """
  Drawings and the Stage are read in the process that holds the person's WebSocket. A stuck database may keep that
  connection waiting for one read of two seconds, and what the read would have shown comes with the next one.
  """
  use ChalkSync.WhiteboardV1.PostgresRepositoryCase, async: false

  alias ChalkSync.Database
  alias ChalkSync.DocumentAnnotation.Repository, as: Documents
  alias ChalkSync.Presenting.Repository, as: Stage
  alias ChalkSync.Presenting.RepositoryFixtures, as: Fixtures
  alias ChalkSync.ScreenAnnotation.{Proof, Repository}
  alias ChalkSync.StuckDatabase
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.Transport.Socket.Annotation
  alias ChalkSync.Transport.Socket.DocumentAnnotation
  alias ChalkSync.Transport.Socket.Presenting
  alias ChalkSync.UUID

  # Without the limit one read holds the connection for 60 seconds.
  @moduletag timeout: 100_000
  @one_read 1_900..2_900

  setup ctx do
    on_exit(fn -> Fixtures.cleanup_presenting(ctx.connection, ctx.host.episode) end)
  end

  test "a shared screen's drawing comes back with the next read", ctx do
    share = Proof.publish_screen(ctx.host, ctx.connection, &on_exit/1)
    {:ok, %{"layer_id" => layer}} = Repository.command(ctx.host, bind(share))
    state = Map.merge(socket(ctx.participant), %{screen_annotation: true, annotation: nil})
    assert {[%{"type" => "annotation_state"}], state} = sent(Annotation.changed(state))

    {held, result} =
      StuckDatabase.held("sync_screen_annotation_layers", fn -> Annotation.changed(state) end)

    assert held in @one_read
    {_withdrawn, state} = sent(result)

    assert {[%{"type" => "annotation_state", "state" => %{"layer" => %{"layer_id" => ^layer}}}],
            _state} = sent(Annotation.changed(state))
  end

  test "a drawing helper stays attached and follows the next change", ctx do
    share = Proof.publish_screen(ctx.host, ctx.connection, &on_exit/1)
    {:ok, %{"layer_id" => layer}} = Repository.command(ctx.host, bind(share))

    attachment = %{
      identity: ctx.host,
      publication: share.publication,
      layer: layer,
      expires_at_ms: System.system_time(:millisecond) + 60_000
    }

    state =
      Map.merge(socket(ctx.host), %{
        screen_annotation: true,
        annotation: nil,
        attachment: attachment
      })

    assert {[%{"type" => "annotation_state"}], state} = sent(Annotation.changed(state))

    {held, result} =
      StuckDatabase.held("sync_screen_annotation_layers", fn -> Annotation.changed(state) end)

    assert held in @one_read

    # The helper app leaves for good when it is told that there is no drawing, so it is told nothing.
    assert {[], state} = sent(result)

    pause = Proof.command(layer, 1, %{"kind" => "pause", "paused" => true})
    assert {:ok, _} = Repository.command(ctx.host, pause)

    assert {[%{"type" => "annotation_changed", "revision" => 2}], _state} =
             sent(Annotation.changed(state))
  end

  test "a document's drawing comes back with the next read", ctx do
    document = present(ctx)
    page = %{"document_id" => document, "page" => 1}
    watch = %{"type" => "document_annotation_watch", "target" => page}

    state =
      Map.merge(socket(ctx.host), %{
        document_annotation: true,
        document_annotation_target: nil,
        document_annotation_witness: nil,
        document_annotation_commands: []
      })

    assert {[%{"state" => %{"layer" => %{"layer_id" => layer}}}], state} =
             sent(DocumentAnnotation.handle(watch, state))

    commit = %{
      "type" => "document_annotation_command",
      "operation_id" => Proof.operation_id(System.system_time(:millisecond)),
      "target" => page,
      "layer_id" => layer,
      "fence" => 1,
      "command" => %{"kind" => "commit", "draft" => Proof.draft()}
    }

    assert {:ok, _} = Documents.command(ctx.host, commit)

    {held, result} =
      StuckDatabase.held("sync_document_annotation_layers", fn ->
        DocumentAnnotation.info(:changed, state)
      end)

    assert held in @one_read
    {_withdrawn, state} = sent(result)

    assert {[%{"type" => "document_annotation_state", "state" => %{"marks" => [_mark]}}], _state} =
             sent(DocumentAnnotation.info(:changed, state))
  end

  test "the Stage is read again soon, not at the slow poll", ctx do
    document = present(ctx)
    state = Map.merge(socket(ctx.host), %{presenting: true, presenting_state: nil})

    for table <- ["sync_presenting_states", "sync_presenting_documents"] do
      {held, result} = StuckDatabase.held(table, fn -> Presenting.initial_snapshot(state) end)
      assert held in @one_read
      assert {[], waiting} = sent(result)
      # A change that arrives meanwhile and fails as well does not start a second series of tries.
      {_held, result} = StuckDatabase.held(table, fn -> Presenting.changed(waiting) end)
      assert {[], waiting} = sent(result)

      assert_receive :presenting_retry, 2_100
      refute_received :presenting_retry

      assert {[%{"type" => "presenting_state", "state" => %{"documents" => [shown]}}], _state} =
               sent(Presenting.retry(waiting))

      assert shown["document_id"] == document
    end
  end

  test "people who waited through a stall do not cost the class its connection" do
    [connection] = SyncPostgres.start_connections(SyncPostgres.database_url!(), 1)
    session = fn -> Postgrex.query!(connection, "select pg_backend_pid()", []).rows end
    before = session.()

    stall = Task.async(fn -> Postgrex.query!(connection, "select pg_sleep(2.5)", []) end)
    Process.sleep(50)

    reads =
      for _person <- 1..10,
          do: Task.async(fn -> Database.projection_read(connection, "select 1", []) end)

    assert Enum.all?(Task.await_many(reads), &match?({:error, _reason}, &1))
    Task.await(stall)
    assert session.() == before
    TestProcess.stop(connection)
  end

  defp socket(identity), do: %{phase: :live, identity: identity, observability: nil}

  defp bind(share), do: Proof.bind_frame(share.publication)

  defp present(ctx) do
    document = Fixtures.attachment(ctx)
    episode = ctx.host.episode

    Postgrex.query!(
      ctx.connection,
      """
      insert into presenting_document_pages (tenant_id, space_id, document_id, page, width, height, status)
      values ($1, $2, $3, 1, 1275, 1650, 'pending')
      """,
      Enum.map([episode.tenant_id, episode.space_id, document], &UUID.dump!/1)
    )

    assert {:ok, _} = Stage.command(ctx.host, Fixtures.frame("present", document))
    document
  end

  defp sent({:ok, state}), do: {[], state}

  defp sent({:push, frames, state}),
    do: {Enum.map(frames, fn {:text, wire} -> JSON.decode!(wire) end), state}

  defp sent({:stop, _, {_code, reason}, _state}), do: flunk("the connection closed: #{reason}")
end
