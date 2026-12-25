defmodule ChalkSync.Live.PresenceDeparturePostgresTest do
  @moduledoc "What the people still in a call receive when somebody leaves it for good."
  use ChalkSync.ServerCase, async: false

  alias ChalkSync.Auth.DevTokenVerifier
  alias ChalkSync.Episodes.Coordinator
  alias ChalkSync.Live.MediaPlaneTestAdapter
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestWSClient, as: Client
  alias ChalkSync.UUID

  @path "/v1/sync?participant_devices=1&participant_device_admissions=1&device_kind=mac"
  @names [:watcher, :other, :dropper, :laptop, :phone]

  setup_all do
    connections = SyncPostgres.start_connections(SyncPostgres.database_url!(), 4)

    previous =
      for key <- [:stateholder, :database_connections, :media_plane],
          into: %{},
          do: {key, Application.get_env(:chalk_sync, key)}

    Application.put_env(:chalk_sync, :stateholder, Postgres)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))

    {:ok, adapter} =
      MediaPlaneTestAdapter.start_link(outcomes: %{observe_episode_publications: {:ok, []}})

    Application.put_env(:chalk_sync, :media_plane, {MediaPlaneTestAdapter, adapter})

    on_exit(fn ->
      for {key, value} <- previous, do: SyncPostgres.restore_env(key, value)
      for pid <- connections, do: ChalkSync.TestProcess.stop(pid)
    end)

    {:ok, connection: hd(connections)}
  end

  # A call of five where the last two seats are one person on two devices.
  setup %{connection: connection, port: port} do
    fixture =
      SyncPostgres.seed_episode(connection, 5, %{}, %{
        participants: for(_ <- @names, do: %{identity_kind: "user"})
      })

    on_exit(fn -> SyncPostgres.cleanup(connection, fixture.episode) end)
    seats = Map.new(Enum.zip(@names, fixture.identities))

    Postgrex.query!(
      connection,
      "update participants set identity_id = (select identity_id from participants where id = $1) where id = $2",
      [UUID.dump!(seats.laptop.participant_id), UUID.dump!(seats.phone.participant_id)]
    )

    room = for name <- @names, do: {name, join(port, seats[name])}

    # Every arrival replaces the presence of the people already there, so everyone starts from the
    # snapshot that has the whole room.
    room =
      Map.new(room, fn {name, session} ->
        {name, %{until(session, &everyone_connected?/1) | read: []}}
      end)

    {:ok, episode: fixture.episode, seats: seats, room: room}
  end

  test "each person left gets one small message, and nobody who joins later sees the seat",
       %{port: port, episode: episode, seats: seats, room: room} do
    phone = seats.phone.participant_id
    room = room |> commit_leave(:phone) |> deliver_leave(episode, seats, :phone)

    for name <- [:watcher, :other, :dropper, :laptop] do
      session = until(room[name], &presence?/1)

      # The same person's laptop is another seat, so nothing is said about it.
      assert [%{"type" => "projection_event", "sequence" => 1, "item" => item} = frame] =
               Enum.filter(session.read, &presence?/1)

      assert frame |> JSON.encode!() |> byte_size() < 512

      assert item == %{
               "participant_id" => phone,
               "state" => "disconnected",
               "speaking" => false,
               "active_speaker" => false
             }
    end

    Client.close_tcp(room.other.client)
    %{read: [%{"items" => items} | _]} = port |> join(seats.other) |> until(&presence?/1)
    states = Map.new(items, &{&1["participant_id"], &1["state"]})

    assert states ==
             Map.new([:watcher, :other, :dropper, :laptop], fn name ->
               {seats[name].participant_id, "connected"}
             end)
  end

  test "someone who left is not shown as disconnected before the event that says they left",
       %{episode: episode, seats: seats, room: room} do
    phone = seats.phone.participant_id

    # The leave is committed, and another person's connection drops before the room hears of it.
    room = commit_leave(room, :phone)
    {dropper, room} = Map.pop!(room, :dropper)
    Client.close_tcp(dropper.client)
    watcher = until(room.watcher, &about?(&1, seats.dropper.participant_id))

    room = deliver_leave(%{room | watcher: watcher}, episode, seats, :phone)
    watcher = until(room.watcher, &about?(&1, phone))

    # Newest first, so what follows the event in the list was read before it.
    [_left | before] = Enum.drop_while(watcher.read, &(not left?(&1, phone)))
    refute Enum.any?(before, &about?(&1, phone))
  end

  test "a room reads a missed event once, not once for each socket",
       %{episode: episode, seats: seats, room: room} do
    coordinator = Coordinator.whereis(episode)
    room = commit_leave(room, :phone)
    :sys.suspend(coordinator)

    # Many requests to repair are waiting when the Coordinator gets to the first.
    for _ <- 1..50, do: send(coordinator, :repair_now)
    reads = {Postgres, :recovery_page, 3}
    repairs = {Postgres, :recover_episode, 2}
    for call <- [reads, repairs], do: :erlang.trace_pattern(call, true, [:call_count])

    on_exit(fn ->
      for call <- [reads, repairs], do: :erlang.trace_pattern(call, false, [:call_count])
    end)

    :sys.resume(coordinator)
    for {_name, session} <- room, do: until(session, &left?(&1, seats.phone.participant_id))
    :sys.get_state(coordinator)

    # The regular repair timer can add a repair, or have read the event before the count began.
    assert {:call_count, read} = :erlang.trace_info(reads, :call_count)
    assert read <= 1
    assert {:call_count, repaired} = :erlang.trace_info(repairs, :call_count)
    assert repaired <= 2
  end

  # Leaves as an app does. Postgres has committed it once the answer arrives, and the room only hears
  # of it when the Coordinator next looks.
  defp commit_leave(room, name) do
    client =
      Client.send_json(room[name].client, %{
        "type" => "operation",
        "command_id" => "presence_departure_leave",
        "name" => "participant_leave",
        "payload" => %{}
      })

    session = until(%{room[name] | client: client}, &(&1["type"] == "ack"))
    assert %{"outcome" => "committed"} = hd(session.read)
    %{room | name => session}
  end

  # Everyone hears of the leave, then the person's own connection closes.
  defp deliver_leave(room, episode, seats, name) do
    %{"revision" => revision} = Enum.find(room[name].read, &(&1["type"] == "ack"))
    Coordinator.hint(episode, revision)

    room =
      Map.new(room, fn {other, session} ->
        {other, until(session, &left?(&1, seats[name].participant_id))}
      end)

    Client.close_tcp(room[name].client)
    Map.delete(room, name)
  end

  defp join(port, identity) do
    {:ok, client} = Client.connect(port, @path)

    client =
      Client.send_json(client, %{
        "type" => "hello",
        "protocol" => 1,
        "token" => token(identity),
        "streams" =>
          Map.new(["control", "media", "presence", "requests"], &{&1, %{"cursor" => nil}})
      })

    session = until(%{client: client, read: []}, &(&1["type"] == "welcome"))
    client = Client.acknowledge_recovery(session.client, hd(session.read))
    until(%{session | client: client}, &(&1["type"] == "recovery_complete"))
  end

  # Reads until some frame, already read or new, matches. `read` keeps every frame, newest first.
  defp until(session, match?) do
    if Enum.any?(session.read, match?) do
      session
    else
      assert {:json, frame, client} = Client.recv(session.client)
      until(%{client: client, read: [frame | session.read]}, match?)
    end
  end

  defp presence?(frame), do: frame["stream"] == "presence"

  defp about?(frame, participant_id),
    do: presence?(frame) and frame["item"]["participant_id"] == participant_id

  defp left?(frame, participant_id),
    do:
      frame["name"] == "participant_left" and
        frame["payload"]["participant_id"] == participant_id

  defp everyone_connected?(%{"type" => "projection_snapshot", "stream" => "presence"} = frame),
    do: Enum.count(frame["items"], &(&1["state"] == "connected")) == length(@names)

  defp everyone_connected?(_frame), do: false

  defp token(identity) do
    DevTokenVerifier.token(%{
      "tenant_id" => identity.episode.tenant_id,
      "space_id" => identity.episode.space_id,
      "episode_id" => identity.episode.episode_id,
      "participant_id" => identity.participant_id,
      "participant_generation" => identity.participant_generation,
      "admission_lifecycle_intent_id" => identity.admission_lifecycle_intent_id,
      "role" => identity.role,
      "capabilities" => identity.capabilities,
      "issued_at" => 1,
      "expires_at" => 4_102_444_800
    })
  end
end
