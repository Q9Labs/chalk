defmodule ChalkSync.RecordedPointersTest do
  use ChalkSync.WhiteboardV1.PostgresRepositoryCase, async: false

  alias ChalkSync.RecordedPointers
  alias ChalkSync.ScreenAnnotation.{Presence, Proof, Repository}
  alias ChalkSync.Transport.Socket.Annotation
  alias ChalkSync.Transport.SocketWhiteboardV1.Views
  alias ChalkSync.UUID

  setup %{host: host, connection: connection} do
    start_supervised!({RecordedPointers, connection: connection})
    Proof.publish_screen(host, connection, &on_exit/1)
  end

  test "pointing at a shared screen is saved for the video while the class is recorded", ctx do
    recording = record(ctx, "capturing_segmented")

    assert {:ok, %{"layer_id" => layer}} =
             Repository.command(ctx.host, Proof.bind_frame(ctx.publication))

    state = projection(ctx.host)
    :ok = Presence.join(ctx.host.episode, ctx.host.participant_id)
    assert {:push, _, state} = Annotation.changed(state)

    # A pen that hovers is not pointing.
    point(state, layer, "ink", 7)
    Process.sleep(70)
    point(state, layer, "pointer", 40)
    assert :ok = GenServer.call(RecordedPointers, :flush)

    host = ctx.host.participant_id
    assert [["pointer", at_ms, moment]] = saved(ctx.connection, recording)

    assert %{
             "surface" => "screen",
             "sharer_id" => ^host,
             "participant_id" => ^host,
             "name" => name,
             "color" => "#" <> _,
             "samples" => [[^at_ms, 40, 50]]
           } = moment

    assert is_binary(name)
    assert_in_delta at_ms, System.system_time(:millisecond), 5_000
  end

  test "samples keep to the video's frame rate, and each surface is a moment of its own", ctx do
    recording = record(ctx, "capture_leased")

    author = %{
      "participant_id" => ctx.host.participant_id,
      "display_name" => "Host",
      "color" => "#e55050"
    }

    board = %{"surface" => "whiteboard"}
    page = %{"surface" => "page", "document_id" => UUID.generate(), "page" => 2}
    start = System.system_time(:millisecond)

    for offset <- 0..600//20,
        do: RecordedPointers.add(ctx.host.episode, board, author, {start + offset, offset / 2, 1})

    RecordedPointers.add(ctx.host.episode, page, author, {start, 1, 2})
    assert :ok = GenServer.call(RecordedPointers, :flush)

    moments = for ["pointer", ^start, moment] <- saved(ctx.connection, recording), do: moment
    assert %{"samples" => samples} = Enum.find(moments, &(&1["surface"] == "whiteboard"))
    assert length(samples) == 11

    assert %{"page" => 2, "samples" => [[^start, 1, 2]]} =
             Enum.find(moments, &(&1["surface"] == "page"))

    assert length(moments) == 2
  end

  test "on the whiteboard, only the cursor of who runs it is saved", ctx do
    recording = record(ctx, "capturing_segmented")

    move = fn capabilities, x ->
      identity = %{ctx.host | capabilities: capabilities}
      state = %{identity: identity, display_name: "Teacher", presence_windows: %{}}
      assert {:ok, _state} = Views.cursor(%{x: x, y: 20.5}, state)
    end

    move.(["drawWhiteboard"], 1)
    move.(["drawWhiteboard", "manageWhiteboard"], 2)
    assert :ok = GenServer.call(RecordedPointers, :flush)

    assert [["pointer", at_ms, moment]] = saved(ctx.connection, recording)
    assert %{"surface" => "whiteboard", "name" => "Teacher"} = moment
    assert [[^at_ms, 2, 20.5]] = moment["samples"]
  end

  test "a class that nobody records is asked about once, then left alone", ctx do
    author = %{
      "participant_id" => ctx.host.participant_id,
      "display_name" => "Host",
      "color" => "#e55050"
    }

    add = fn at ->
      RecordedPointers.add(ctx.host.episode, %{"surface" => "whiteboard"}, author, {at, 1, 1})
    end

    recording = record(ctx, "capture_complete")
    add.(1_000)
    assert :ok = GenServer.call(RecordedPointers, :flush)
    assert [] = saved(ctx.connection, recording)
    add.(2_000)
    assert %{episodes: episodes} = :sys.get_state(RecordedPointers)
    assert episodes == %{}
  end

  test "without the server nothing is saved and nobody is held up", ctx do
    stop_supervised!(RecordedPointers)

    assert :ok =
             RecordedPointers.add(ctx.host.episode, %{"surface" => "whiteboard"}, %{}, {1, 1, 1})
  end

  defp point(state, layer, tool, x) do
    frame = %{
      "type" => "annotation_presence",
      "layer_id" => layer,
      "fence" => state.annotation.fence,
      "cursor" => %{"point" => %{"x" => x, "y" => 50}, "tool" => tool},
      "draft" => nil
    }

    assert {:ok, _state} = Annotation.handle(frame, state)
  end

  defp projection(identity) do
    %{
      phase: :live,
      identity: identity,
      screen_annotation: true,
      annotation: nil,
      annotation_commands: [],
      observability: nil
    }
  end

  defp saved(connection, recording) do
    Postgrex.query!(
      connection,
      "select kind, at_ms, moment from recording_moments where recording_id = $1 order by ordinal",
      [uuid(recording)]
    ).rows
    |> Enum.reject(&match?(["checkpoint" | _], &1))
  end

  defp record(%{host: %{episode: episode}, connection: connection}, state) do
    [recording, reservation] = [UUID.generate(), UUID.generate()]
    keys = [uuid(episode.tenant_id), uuid(episode.space_id), uuid(episode.episode_id)]

    Postgrex.query!(
      connection,
      "insert into recordings (id, tenant_id, space_id, episode_id, status, storage_provider) values ($1, $2, $3, $4, 'pending', 's3')",
      [uuid(recording) | keys]
    )

    Postgrex.query!(
      connection,
      """
      insert into recording_reservations
        (id, tenant_id, space_id, episode_id, recording_id, idempotency_key, request_fingerprint,
         policy_snapshot_version, participant_count, max_duration_seconds, input_bitrate_bps, state,
         starts_at, ends_at)
      values ($1, $2, $3, $4, $5, $1::uuid::text, decode(repeat('00', 32), 'hex'), 'episode_config.v2', 1, 60, 1000,
              'reserved', now(), now() + interval '1 minute')
      """,
      [uuid(reservation)] ++ keys ++ [uuid(recording)]
    )

    Postgrex.query!(
      connection,
      "insert into recording_pipelines (recording_id, tenant_id, reservation_id, capture_epoch, state) values ($1, $2, $3, 1, $4)",
      [uuid(recording), hd(keys), uuid(reservation), state]
    )

    on_exit(fn ->
      for {table, key} <- [
            recording_pipelines: "recording_id",
            recording_reservations: "recording_id",
            recordings: "id"
          ],
          do:
            Postgrex.query!(connection, "delete from #{table} where #{key} = $1", [
              uuid(recording)
            ])
    end)

    recording
  end
end
