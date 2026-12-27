defmodule ChalkSync.Chat.AppendPostgresTest do
  # The rules of a chat message live in `sync_chat_append`. These tests ask the database itself.
  use ExUnit.Case, async: false

  alias ChalkSync.Chat
  alias ChalkSync.Chat.Repository.Postgres, as: Repository
  alias ChalkSync.Contract.GeneratedV1
  alias ChalkSync.Database.Listener
  alias ChalkSync.Fanout.Collaboration
  alias ChalkSync.Fanout.Collaboration.PostgresNotifications
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.UUID

  @database_url System.get_env("CHALK_SYNC_TEST_DATABASE_URL") ||
                  System.get_env("CHALK_DATABASE_URL")

  setup do
    previous = Application.get_env(:chalk_sync, :database_connections)
    connections = SyncPostgres.start_connections(@database_url, 8)
    Enum.each(connections, &Process.unlink/1)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))

    fixture =
      SyncPostgres.seed_episode(hd(connections), 2, %{}, %{
        participants: [%{role: "owner"}, %{role: "collaborator"}]
      })

    on_exit(fn ->
      SyncPostgres.cleanup(hd(connections), fixture.episode)
      SyncPostgres.restore_env(:database_connections, previous)
      Enum.each(connections, &TestProcess.stop/1)
    end)

    [sender, other] = fixture.identities

    %{
      connection: hd(connections),
      connections: connections,
      episode: fixture.episode,
      sender: sender,
      other: other
    }
  end

  test "a message is announced with its save: the message first, then the head", ctx do
    listen()
    {:ok, %{outcome: :committed, message: message, head: head}} = say(ctx.sender, "hello")
    assert head == %{head_sequence: "1", retained_floor_sequence: "1"}

    assert {:chat_message, frame} = notification()
    assert GeneratedV1.valid_server_frame?(frame)
    assert frame["text"] == "hello"
    assert frame["message_id"] == message.message_id
    assert {:chat_head, %{"head_sequence" => "1"}} = notification()

    {:ok, page} =
      Repository.read_page(ctx.episode, %{direction: :newer, cursor_sequence: "0", limit: 10})

    assert [saved] = page.messages
    assert Map.take(saved, Map.keys(message)) == message
  end

  test "a message too long for a notification leaves the head to make everybody fetch it", ctx do
    listen()
    text = String.duplicate("ш", 4_000)
    assert {:ok, %{message: %{text: ^text}}} = say(ctx.sender, text, "long")
    assert {:chat_head, %{"head_sequence" => "1"}} = notification()
    refute_receive {:notification, _pid, _ref, _channel, _payload}, 100
  end

  test "the same message sent many times at once is saved and announced once", ctx do
    listen()

    outcomes =
      at_once(ctx, 1..16, fn _ ->
        {:ok, saved} = say(ctx.sender, "hello", "same")
        {saved.outcome, saved.message.message_id}
      end)

    assert Enum.count(outcomes, &match?({:committed, _id}, &1)) == 1
    assert outcomes |> Enum.map(&elem(&1, 1)) |> Enum.uniq() |> length() == 1
    assert texts(ctx) == ["hello"]
    assert {:chat_message, _frame} = notification()
    assert {:chat_head, _frame} = notification()
    refute_receive {:notification, _pid, _ref, _channel, _payload}, 100
    assert {:error, :client_message_id_conflict} = say(ctx.sender, "something else", "same")
  end

  test "a flood sent at once stops at exactly thirty, and the numbers have no gap", ctx do
    answers = at_once(ctx, 1..48, &say(ctx.sender, "message #{&1}"))
    assert Enum.count(answers, &match?({:ok, _saved}, &1)) == 30
    assert Enum.count(answers, &(&1 == {:error, :rate_limited})) == 18
    sequences = for {:ok, %{message: message}} <- answers, do: String.to_integer(message.sequence)
    assert Enum.sort(sequences) == Enum.to_list(1..30)
    # Somebody else still can.
    assert {:ok, %{message: %{sequence: "31"}}} = say(ctx.other, "hello")
  end

  test "a retry of a saved message is answered although the window is full", ctx do
    for number <- 1..30, do: {:ok, _saved} = say(ctx.sender, "message #{number}")
    assert {:ok, %{outcome: :duplicate}} = say(ctx.sender, "message 3")
    assert {:error, :rate_limited} = say(ctx.sender, "message 31")
  end

  test "who left, who may not chat and an ended class are refused, and nothing is saved", ctx do
    stale = %{ctx.sender | participant_generation: ctx.sender.participant_generation + 1}
    assert {:error, :participant_stale} = say(stale, "hello")

    run(ctx, "update participants set capabilities = '{subscribe}' where id = $1", ctx.sender)
    assert {:error, :capability_denied} = say(ctx.sender, "hello")

    run(ctx, "update participants set status = 'leaving' where id = $1", ctx.other)
    assert {:error, :participant_stale} = say(ctx.other, "hello")
    assert texts(ctx) == []
  end

  test "a save cut off halfway leaves no message and tells nobody, and the retry saves it", ctx do
    listen()
    {:ok, _first} = say(ctx.other, "first")
    {{:chat_message, _}, {:chat_head, _}} = {notification(), notification()}
    [holder, victim | _rest] = ctx.connections
    parent = self()

    lock =
      Task.async(fn ->
        Postgrex.transaction(holder, fn transaction ->
          sql = "select 1 from sync_chat_streams where space_id = $1 for update"
          Postgrex.query!(transaction, sql, [UUID.dump!(ctx.episode.space_id)])
          send(parent, :locked)
          receive do: (:go_on -> :ok)
        end)
      end)

    assert_receive :locked, 2_000

    cut =
      Task.async(fn ->
        Process.put(:sync_test_transaction, victim)
        say(ctx.sender, "hello")
      end)

    killer = Enum.at(ctx.connections, 5)

    kill = """
    select pg_terminate_backend(pid) from pg_stat_activity
    where wait_event_type = 'Lock' and query like '%from sync_chat_append(%'
    """

    assert Enum.any?(1..60, fn _ ->
             Postgrex.query!(killer, kill, []).num_rows == 1 or (Process.sleep(10) && false)
           end)

    send(lock.pid, :go_on)
    Task.await(lock)
    assert {:error, :dependency_unavailable} = Task.await(cut)
    refute_receive {:notification, _pid, _ref, _channel, _payload}, 100
    assert texts(ctx) == ["first"]
    assert {:ok, %{message: %{sequence: "2"}}} = say(ctx.sender, "hello")
    assert {:chat_message, %{"text" => "hello"}} = notification()
  end

  test "people here hear of a message once, also when the database's notice never arrives", ctx do
    fanout = start_supervised!({Collaboration, name: nil})
    :ok = Collaboration.subscribe(fanout, ctx.episode)
    input = %{client_message_id: id("hello"), text: "hello", attachment_ids: []}
    {%{"outcome" => "accepted"}, tell_others} = Chat.send_chat(ctx.sender, input, fanout: fanout)
    tell_others.()
    assert_receive {:collaboration_frame, %{"type" => "chat_message", "text" => "hello"} = frame}
    assert_receive {:collaboration_frame, %{"type" => "chat_head", "head_sequence" => "1"}}

    Collaboration.accept_external(fanout, :chat_message, ctx.episode, frame)
    refute_receive {:collaboration_frame, %{"type" => "chat_message"}}, 100
  end

  test "a class hears how far its chat is when Sync listens again after a break", ctx do
    :ok = Collaboration.subscribe(ctx.episode)
    on_exit(fn -> Collaboration.unsubscribe(ctx.episode) end)
    {:ok, %{outcome: :committed}} = say(ctx.sender, "said while nobody listened")
    refute_receive {:collaboration_frame, _frame}, 100

    {:noreply, :state} =
      ChalkSync.Fanout.PostgresNotifications.handle_info({Listener, :ready}, :state)

    assert_receive {:collaboration_frame, %{"type" => "chat_head", "head_sequence" => "1"}}, 1_000
  end

  defp say(identity, text, name \\ nil) do
    input = %{client_message_id: id(name || text), text: text, attachment_ids: []}
    Repository.append(identity, input)
  end

  defp id(name), do: "chat-append-" <> Base.encode16(name)

  defp at_once(ctx, range, work) do
    range
    |> Enum.map(fn number ->
      Task.async(fn ->
        Process.put(:sync_test_transaction, Enum.at(ctx.connections, rem(number, 8)))
        work.(number)
      end)
    end)
    |> Task.await_many(10_000)
  end

  defp listen do
    {:ok, options} = ChalkSync.Database.listener_options(@database_url)
    listener = start_supervised!({Postgrex.Notifications, options})

    for channel <- PostgresNotifications.channels(),
        do: Postgrex.Notifications.listen!(listener, channel)
  end

  defp notification do
    assert_receive {:notification, _pid, _ref, channel, payload}, 1_000
    {:ok, {kind, _episode, frame}} = PostgresNotifications.decode_notification(channel, payload)
    {kind, frame}
  end

  defp run(ctx, sql, identity),
    do: Postgrex.query!(ctx.connection, sql, [UUID.dump!(identity.participant_id)])

  defp texts(ctx) do
    sql = "select message_text from sync_chat_messages where episode_id = $1 order by sequence"
    List.flatten(Postgrex.query!(ctx.connection, sql, [UUID.dump!(ctx.episode.episode_id)]).rows)
  end
end
