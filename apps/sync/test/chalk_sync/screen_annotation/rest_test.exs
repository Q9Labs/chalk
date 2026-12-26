defmodule ChalkSync.ScreenAnnotation.RestTest do
  @moduledoc "A socket stops polling only while nothing can change without waking it."
  use ChalkSync.WhiteboardV1.PostgresRepositoryCase, async: false

  alias ChalkSync.Database.Listener
  alias ChalkSync.ScreenAnnotation.{Availability, Fanout, Presence, Proof, Repository}
  alias ChalkSync.SyncPostgres
  alias ChalkSync.Transport.Socket.Annotation
  alias ChalkSync.UUID

  setup %{host: host, connection: connection} do
    selector = Application.fetch_env!(:chalk_sync, :database_connections)
    on_exit(fn -> Application.put_env(:chalk_sync, :database_connections, selector) end)

    start_supervised!(SyncPostgres.listener())
    start_supervised!({Fanout, source_id: UUID.generate()})
    listener = await_listener(connection)
    on_exit(fn -> clear_share(connection, host.episode) end)
    {:ok, selector: selector, listener: listener}
  end

  test "with nothing shared, a tick reads only at the slow check", ctx do
    count_reads(ctx.selector)
    assert {:ok, state} = Annotation.tick(socket(ctx.participant))
    assert reads() == 1

    state = Enum.reduce(1..5, state, fn _, state -> elem(Annotation.tick(state), 1) end)
    assert reads() == 0

    left = state.annotation_rest_until - System.monotonic_time(:millisecond)
    assert left in 7_000..12_000
    due = %{state | annotation_rest_until: System.monotonic_time(:millisecond)}
    assert {:ok, _state} = Annotation.tick(due)
    assert reads() == 1
  end

  test "a new layer wakes a resting socket, and losing access or the share reaches it", ctx do
    assert {:ok, state} = Annotation.tick(socket(ctx.participant))
    assert Map.has_key?(state, :annotation_rest_until)

    # Access given while nothing is shared wakes nobody, but the read a new layer causes finds it.
    Postgrex.query!(
      ctx.connection,
      "update participants set capabilities = array_append(capabilities, 'drawWhiteboard') where id = $1",
      [uuid(ctx.participant.participant_id)]
    )

    {layer, state} = share_with(state, ctx)
    assert state.annotation.can_draw

    # With a layer stored, every tick reads again.
    count_reads(ctx.selector)
    assert {:ok, state} = Annotation.tick(state)
    assert {:ok, state} = Annotation.tick(state)
    assert reads() == 2

    only_hosts = Proof.command(layer, 1, %{"kind" => "set_policy", "policy" => "hosts"})
    assert {:ok, _} = Repository.command(ctx.host, only_hosts)
    assert_receive :annotation_changed, 1_000

    assert {:push, [_frame], %{annotation: %{can_draw: false}} = state} =
             Annotation.changed(state)

    flush_wakeups()

    clear_share(ctx.connection, ctx.host.episode)
    assert_receive :annotation_changed, 1_000
    assert {:push, [frame], state} = Annotation.changed(state)
    assert %{"type" => "annotation_closed", "reason" => "share_ended"} = decode(frame)
    reads()
    assert {:ok, _state} = Annotation.tick(state)
    assert reads() == 0
  end

  # Lifting a pause restores the stored layer without a notification.
  test "a paused screen keeps its layer, so the socket keeps polling and sees it return", ctx do
    assert {:ok, state} = Annotation.tick(socket(ctx.participant))
    {_layer, state} = share_with(state, ctx)
    pause_screen(ctx)
    assert {:push, _, %{annotation: nil} = state} = Annotation.tick(state)
    assert {:ok, state} = Annotation.tick(state)

    Postgrex.query!(ctx.connection, "delete from sync_media_pauses where episode_id = $1", [
      uuid(ctx.host.episode.episode_id)
    ])

    assert {:push, [frame], %{annotation: %{}}} = Annotation.tick(state)
    assert %{"type" => "annotation_state", "state" => %{}} = decode(frame)
  end

  test "a live share without a layer keeps the socket polling", ctx do
    Proof.publish_screen(ctx.host, ctx.connection, &on_exit/1)
    count_reads(ctx.selector)
    assert {:ok, state} = Annotation.tick(socket(ctx.participant))
    assert {:ok, _state} = Annotation.tick(state)
    assert reads() == 2
  end

  test "a read that raced a change does not rest", ctx do
    test = self()

    Application.put_env(:chalk_sync, :database_connections, fn episode, offset ->
      if self() == test, do: Presence.change(episode, true)
      ctx.selector.(episode, offset)
    end)

    assert {:ok, state} = Annotation.tick(socket(ctx.participant))
    refute Map.has_key?(state, :annotation_rest_until)
    assert_receive :annotation_changed
  end

  test "a failed read does not rest, and the next tick reads again", ctx do
    unreachable =
      start_supervised!(
        {Postgrex, hostname: "127.0.0.1", port: 1, database: "none", username: "none"}
      )

    count_reads(fn _episode, _offset -> unreachable end)
    assert {:ok, state} = Annotation.tick(socket(ctx.participant))
    assert {:ok, _state} = Annotation.tick(state)
    assert reads() == 2
  end

  # An older viewer is shown no layer when the sharer burns ink into the video, but one is stored.
  test "a withheld layer keeps the socket polling", ctx do
    share(ctx, %{"burned_in" => true})
    count_reads(ctx.selector)
    assert {:ok, %{annotation: nil} = state} = Annotation.tick(socket(ctx.participant))
    assert {:ok, _state} = Annotation.tick(state)
    assert reads() == 2
  end

  test "a resting socket still answers a waiting state request on the next tick", ctx do
    request = %{"type" => "annotation_state_request"}
    assert {:push, [_], state} = Annotation.handle(request, socket(ctx.participant))
    assert {:ok, state} = Annotation.handle(request, state)
    assert Map.has_key?(state, :annotation_rest_until)

    due = put_in(state.annotation_snapshot_request, {System.monotonic_time(:millisecond), true})
    assert {:push, [frame], _state} = Annotation.tick(due)
    assert %{"type" => "annotation_state", "state" => nil} = decode(frame)
  end

  test "a helper attachment never rests: it ends on the first tick without its layer", ctx do
    attachment = %{
      layer: UUID.generate(),
      expires_at_ms: System.system_time(:millisecond) + 60_000
    }

    helper = Map.put(socket(ctx.host), :attachment, attachment)

    assert {:stop, :normal, {1008, "annotation attachment ended"}, _state} =
             Annotation.tick(helper)
  end

  test "a dropped listener stops the rest, and its return forces a read", ctx do
    assert {:ok, state} = Annotation.tick(socket(ctx.participant))
    assert Map.has_key?(state, :annotation_rest_until)
    flush_wakeups()

    # The layer opens while nobody listens, so its notification is lost.
    :ok = :sys.suspend(Listener)
    Postgrex.query!(ctx.connection, "select pg_terminate_backend($1)", [ctx.listener])
    layer = share(ctx)
    refute_received :annotation_changed
    :ok = :sys.resume(Listener)

    # Once for the drop, and once LISTEN is back.
    assert_receive :annotation_changed, 5_000
    assert {:push, [frame], state} = Annotation.changed(state)
    assert %{"state" => %{"layer" => %{"layer_id" => ^layer}}} = decode(frame)
    assert_receive :annotation_changed, 5_000
    assert {:ok, %{annotation: %{layer: ^layer}}} = Annotation.changed(state)
  end

  test "while the listener is down, every tick reads", ctx do
    assert {:ok, state} = Annotation.tick(socket(ctx.participant))
    :ok = stop_supervised(Fanout)
    start_supervised!({Agent, fn -> Presence.watch_listener() end})
    assert_receive :annotation_changed

    count_reads(ctx.selector)
    assert {:ok, state} = Annotation.changed(state)
    assert {:ok, state} = Annotation.tick(state)
    assert {:ok, _state} = Annotation.tick(state)
    assert reads() == 3
  end

  test "turning annotation off and on reaches a resting socket on the next tick", ctx do
    start_supervised!(Availability)
    on_exit(fn -> Proof.clear_availability(ctx.connection) end)
    Proof.set_availability(ctx.connection, true)
    assert {:ok, state} = Annotation.tick(socket(ctx.participant))

    Proof.set_availability(ctx.connection, false)
    assert {:push, [_withdrawal], state} = Annotation.tick(state)
    Proof.set_availability(ctx.connection, true)
    assert {:push, [frame], _state} = Annotation.tick(state)
    assert %{"type" => "annotation_state", "state" => nil} = decode(frame)
  end

  defp socket(identity),
    do: %{
      phase: :live,
      screen_annotation: true,
      identity: identity,
      annotation: nil,
      observability: nil
    }

  defp share(ctx, options \\ %{}) do
    %{publication: publication} =
      Proof.publish_screen(ctx.host, ctx.connection, &on_exit/1)

    bind = update_in(Proof.bind_frame(publication)["command"], &Map.merge(&1, options))
    {:ok, %{"layer_id" => layer}} = Repository.command(ctx.host, bind)
    layer
  end

  defp share_with(state, ctx) do
    flush_wakeups()
    layer = share(ctx)
    assert_receive :annotation_changed, 1_000
    assert {:push, [frame], state} = Annotation.changed(state)
    assert %{"state" => %{"layer" => %{"layer_id" => ^layer}}} = decode(frame)
    flush_wakeups()
    {layer, state}
  end

  defp pause_screen(ctx) do
    Postgrex.query!(
      ctx.connection,
      """
      insert into sync_media_pauses (
        tenant_id, space_id, episode_id, participant_id, participant_generation, source, publication_id
      )
      select tenant_id, space_id, episode_id, sharer_id, sharer_generation, 'screen', publication_id
      from sync_screen_annotation_layers where episode_id = $1
      """,
      [uuid(ctx.host.episode.episode_id)]
    )
  end

  defp clear_share(connection, episode) do
    for table <- ["sync_media_pauses", "sync_screen_share_leases"] do
      Postgrex.query!(connection, "delete from #{table} where episode_id = $1", [
        uuid(episode.episode_id)
      ])
    end
  end

  defp count_reads(selector) do
    test = self()

    Application.put_env(:chalk_sync, :database_connections, fn episode, offset ->
      if self() == test, do: send(test, :annotation_read)
      selector.(episode, offset)
    end)
  end

  defp reads(count \\ 0) do
    receive do
      :annotation_read -> reads(count + 1)
    after
      0 -> count
    end
  end

  defp flush_wakeups do
    receive do
      :annotation_changed -> flush_wakeups()
    after
      100 -> :ok
    end
  end

  defp decode({:text, wire}), do: JSON.decode!(wire)

  defp await_listener(connection, old_pid \\ 0) do
    Enum.find_value(1..200, fn _ ->
      case Postgrex.query!(
             connection,
             """
             select pid from pg_stat_activity
             where state = 'idle' and query ilike '%listen %chalk_annotation_presence%' and pid <> $1
             """,
             [old_pid]
           ).rows do
        [[pid]] -> pid
        [] -> Process.sleep(20) && nil
      end
    end) || flunk("annotation listener did not subscribe")
  end
end
