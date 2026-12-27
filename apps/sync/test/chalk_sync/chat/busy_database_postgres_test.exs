defmodule ChalkSync.Chat.BusyDatabasePostgresTest do
  # A message that meets a busy database is asked again for its sender, who writes it once. Nothing else waits for it.
  use ChalkSync.ServerCase, async: false

  alias ChalkSync.AgentCards.SocketCase
  alias ChalkSync.Chat.Repository.Postgres, as: Repository
  alias ChalkSync.Episodes.Coordinator
  alias ChalkSync.Fanout.Collaboration
  alias ChalkSync.Stateholder.Operation
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.TestWSClient, as: Client
  alias ChalkSync.UUID

  defmodule BusyRepository do
    @moduledoc "Gives the answers of a list before its own. `:lost` saves the message first, `:away` stays for good."
    use Agent

    def start_link(answers), do: Agent.start_link(fn -> {answers, 0} end, name: __MODULE__)
    def tries, do: Agent.get(__MODULE__, &elem(&1, 1))

    def append(identity, message) do
      case next() do
        nil ->
          Repository.append(identity, message)

        :lost ->
          {:ok, _saved} = Repository.append(identity, message)
          {:error, :dependency_unavailable}

        :away ->
          # As long as a full queue takes to turn a request away.
          Process.sleep(900)
          {:error, :dependency_unavailable}

        reason ->
          {:error, reason}
      end
    end

    defdelegate head(episode), to: Repository
    defdelegate participant_capabilities(identity), to: Repository
    defdelegate read_receipts(episode), to: Repository

    defp next do
      Agent.get_and_update(__MODULE__, fn
        {[:away], tries} -> {:away, {[:away], tries + 1}}
        {[answer | rest], tries} -> {answer, {rest, tries + 1}}
        {[], tries} -> {nil, {[], tries + 1}}
      end)
    end
  end

  setup do
    settings = [:stateholder, :database_connections, :chat_repository]
    previous = for key <- settings, do: {key, Application.get_env(:chalk_sync, key)}
    connections = SyncPostgres.start_connections(SyncPostgres.database_url!(), 2)
    Enum.each(connections, &Process.unlink/1)
    connection = hd(connections)
    Application.put_env(:chalk_sync, :stateholder, Postgres)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))
    Application.put_env(:chalk_sync, :chat_repository, BusyRepository)

    fixture =
      SyncPostgres.seed_episode(connection, 2, %{}, %{
        participants: [%{role: "owner"}, %{role: "collaborator"}]
      })

    on_exit(fn ->
      SyncPostgres.cleanup(connection, fixture.episode)
      for {key, value} <- previous, do: SyncPostgres.restore_env(key, value)
      Enum.each(connections, &TestProcess.stop/1)
    end)

    [sender, other] = fixture.identities
    %{sender: sender, other: other, episode: fixture.episode, connection: connection}
  end

  test "the messages of one person stay in the order they were sent", ctx do
    busy([:dependency_unavailable, :dependency_unavailable])
    client = ctx |> join() |> say("first") |> say("second")

    {first, client} = result(client, "first")
    {second, _client} = result(client, "second")
    assert first["message"]["sequence"] == "1"
    assert second["message"]["sequence"] == "2"
    assert BusyRepository.tries() == 4
  end

  test "a message that was saved although its answer was lost shows once, for everybody", ctx do
    busy([:lost])
    :ok = Collaboration.subscribe(Collaboration, ctx.episode)
    client = ctx |> join() |> say("hello")

    {%{"outcome" => "accepted", "message" => %{"sequence" => "1"}}, client} =
      result(client, "hello")

    assert_receive {:collaboration_frame, %{"type" => "chat_head", "head_sequence" => "1"}}, 1_000
    {_head, client} = await(client, &(&1["type"] == "chat_head"))
    client = say(client, "again")
    assert {%{"message" => %{"sequence" => "2"}}, _client} = result(client, "again")
  end

  test "a real refusal is an answer at once, also after a busy moment", ctx do
    busy([:capability_denied, :dependency_unavailable, :episode_ended])
    client = ctx |> join() |> say("not allowed")
    assert {%{"error_code" => "capability_denied"}, client} = result(client, "not allowed")
    assert BusyRepository.tries() == 1

    assert {%{"error_code" => "episode_ended"}, _client} =
             client |> say("too late") |> result("too late")

    assert BusyRepository.tries() == 3
  end

  test "ten messages wait side by side, and nothing else waits for them", ctx do
    busy([:away])
    client = join(ctx)
    asked = now()
    client = Enum.reduce(1..10, client, &say(&2, "message #{&1}"))

    # A heartbeat and a raised hand, over and over while the messages wait.
    client =
      Enum.reduce(1..12, client, fn round, client ->
        started = now()
        client = Client.send_json(client, %{"type" => "ping"})
        {_pong, client} = await(client, &(&1["type"] == "pong"))

        hand = "raise-hand-command-#{1000 + round}"
        client = raise_hand(client, hand, rem(round, 2) == 1)
        {_answer, client} = await(client, &(&1["command_id"] == hand))

        assert now() - started < 700
        Process.sleep(250)
        client
      end)

    Enum.reduce(1..10, client, fn number, client ->
      {refused, client} = result(client, "message #{number}")
      assert refused["error_code"] == "dependency_unavailable"
      client
    end)

    assert (now() - asked) in 5_000..7_500
  end

  test "messages that wait are saved for somebody who closed the page", ctx do
    busy([:dependency_unavailable, :dependency_unavailable])
    client = ctx |> join() |> say("goodbye") |> say("and thanks")
    Process.sleep(200)
    Client.close_tcp(client)
    assert saved(ctx, 2) == ["goodbye", "and thanks"]
  end

  test "leaving waits for the messages that were sent before", ctx do
    busy([:dependency_unavailable, :dependency_unavailable])

    client =
      ctx |> join() |> say("goodbye") |> say("and thanks") |> operation("participant_leave")

    client = Client.send_json(client, %{"type" => "ping"})
    {_pong, client} = await(client, &(&1["type"] == "pong"))

    assert {%{"outcome" => "accepted"}, client} = result(client, "goodbye")
    assert {%{"outcome" => "accepted"}, client} = result(client, "and thanks")
    {_decision, _client} = await(client, &(&1["command_id"] == "chat-writes-operation-1"))
    assert saved(ctx, 2) == ["goodbye", "and thanks"]
  end

  test "somebody who leaves and closes the page at once has left, after their message", ctx do
    busy([:dependency_unavailable])
    client = ctx |> join() |> say("goodbye") |> operation("participant_leave")
    Process.sleep(100)
    Client.close_tcp(client)
    assert saved(ctx, 1) == ["goodbye"]

    sql =
      "select count(*) from sync_external_operations where episode_id = $1 and operation_name = 'participant_leave'"

    assert eventually(fn -> rows(ctx, sql) == [[1]] end)
  end

  test "a message that the end of the class overtook is not saved", ctx do
    busy([:away])
    client = ctx |> join() |> say("one more thing")
    {:ok, operation} = Operation.new("chat_writes_end_0001", :tenant_end_episode, %{})

    {:ok, %{external_operation_id: id}} =
      Postgres.begin_internal_operation(ctx.episode, operation)

    ended = {:applied, :episode_ended, %{"reason" => "tenant_recovery"}}
    {:ok, %{revision: revision}} = Postgres.finalize_operation(ctx.episode, id, ended)
    Coordinator.hint(ctx.episode, revision)
    # The socket closes, because the new one starts from the state of an ended class.
    assert closed(client) == 1012
    assert saved(ctx, 0) == []
  end

  test "somebody who was removed hears no more chat, although their page stays open", ctx do
    busy([])
    sender = join(ctx)
    removed = join(%{ctx | sender: ctx.other})
    sender = say(sender, "with them")
    {%{"text" => "with them"}, removed} = await(removed, &(&1["type"] == "chat_message"))
    {%{"outcome" => "accepted"}, sender} = result(sender, "with them")

    target = %{"participantId" => ctx.other.participant_id}
    {:ok, remove} = Operation.new("chat_writes_remove_001", :remove_participant, target)

    {:ok, %{external_operation_id: id}} = Postgres.begin_operation(ctx.sender, remove)

    {:ok, %{revision: revision}} =
      Postgres.finalize_operation(ctx.episode, id, {:confirmed, :provider})

    Coordinator.hint(ctx.episode, revision)
    {_left, removed} = await(removed, &(&1["name"] == "participant_left"))

    sender = say(sender, "without them")
    assert {%{"outcome" => "accepted"}, _sender} = result(sender, "without them")
    # The answer to this ping comes after everything that was on its way to them.
    Process.sleep(200)
    removed = Client.send_json(removed, %{"type" => "ping"})
    assert chat_until_pong(removed) == []
  end

  defp chat_until_pong(client) do
    case Client.recv(client) do
      {:json, %{"type" => "pong"}, _client} -> []
      {:json, %{"type" => "chat_" <> _} = frame, client} -> [frame | chat_until_pong(client)]
      {:json, _frame, client} -> chat_until_pong(client)
    end
  end

  defp busy(answers), do: start_supervised!({BusyRepository, answers})

  defp join(%{port: port, sender: sender}) do
    {:ok, client} = Client.connect(port, "/v1/sync")
    cursor = %{"after_sequence" => nil, "retained_floor_sequence" => nil}

    hello = %{
      "type" => "hello",
      "protocol" => 1,
      "token" => SocketCase.token(sender),
      "streams" =>
        Map.new(["control", "media", "presence", "requests"], &{&1, %{"cursor" => nil}}),
      "extensions" => [%{"name" => "collaboration_v2", "chat_cursor" => cursor}]
    }

    {welcome, client} = client |> Client.send_json(hello) |> await(&(&1["type"] == "welcome"))
    client = Client.acknowledge_recovery(client, welcome)
    {_complete, client} = await(client, &(&1["type"] == "recovery_complete"))
    client
  end

  defp say(client, text) do
    message = %{"type" => "chat_send", "client_message_id" => id(text), "text" => text}
    Client.send_json(client, Map.put(message, "attachment_ids", []))
  end

  defp operation(client, name) do
    operation = %{
      "type" => "operation",
      "command_id" => "chat-writes-operation-1",
      "name" => name
    }

    Client.send_json(client, Map.put(operation, "payload", %{}))
  end

  defp saved(ctx, count) do
    sql = "select message_text from sync_chat_messages where episode_id = $1 order by sequence"
    eventually(fn -> length(rows(ctx, sql)) >= count end)
    List.flatten(rows(ctx, sql))
  end

  defp rows(ctx, sql),
    do: Postgrex.query!(ctx.connection, sql, [UUID.dump!(ctx.episode.episode_id)]).rows

  defp eventually(done?),
    do: Enum.any?(1..40, fn _ -> done?.() or (Process.sleep(100) && false) end)

  defp closed(client) do
    case Client.recv(client) do
      {:closed, code, _reason, _client} -> code
      {:json, _frame, client} -> closed(client)
    end
  end

  defp raise_hand(client, id, raised) do
    command = %{"type" => "command", "command_id" => id, "name" => "set_hand_raised"}
    Client.send_json(client, Map.put(command, "payload", %{"raised" => raised}))
  end

  defp result(client, text), do: await(client, &(&1["client_message_id"] == id(text)))
  defp id(text), do: "chat-writes-" <> Base.encode16(text)

  # The next frame that fits. Frames of other kinds are skipped, but no answer to a message is.
  defp await(client, wanted?) do
    {:json, frame, client} = Client.recv(client)

    cond do
      wanted?.(frame) -> {frame, client}
      frame["type"] == "chat_send_result" -> flunk("an unexpected answer: #{inspect(frame)}")
      true -> await(client, wanted?)
    end
  end

  defp now, do: System.monotonic_time(:millisecond)
end
