defmodule ChalkSync.AgentCards.NegotiationPostgresTest do
  use ChalkSync.AgentCards.SocketCase, async: false

  alias ChalkSync.AgentCards
  alias ChalkSync.AgentCards.Fanout
  alias ChalkSync.StuckDatabase
  alias ChalkSync.TestWSClient, as: Client
  alias ChalkSync.Transport.Socket.Agents, as: SocketAgents
  alias ChalkSync.UUID

  test "a socket without the extension neither receives nor sends card frames", %{
    port: port,
    agent: agent,
    first: first
  } do
    {:ok, legacy} = Client.connect(port, "/v1/sync")
    legacy = hello(legacy, first)
    assert {:json, %{"type" => "welcome"} = welcome, legacy} = Client.recv(legacy)
    refute Map.has_key?(welcome, "agents")
    legacy = Client.acknowledge_recovery(legacy, welcome)
    legacy = recover(legacy)
    {:ok, _drained, legacy} = Client.drain(legacy)
    {agent_client, _snapshot} = session(port, "/v1/sync?agents=1", agent)

    agent_client =
      send_frame(agent_client, %{
        "type" => "agent_card_send",
        "request_id" => "send-hidden",
        "card" => card(1, nil, text_blocks())
      })

    assert {:json, %{"type" => "agent_card_send_result"}, agent_client} =
             recv_agent_frame(agent_client)

    assert_no_agent_frame(legacy)

    legacy =
      send_frame(legacy, %{
        "type" => "agent_card_send",
        "request_id" => "denied",
        "card" => card(2, nil, text_blocks())
      })

    assert {:json, %{"type" => "error", "code" => "protocol_error"}, legacy} = Client.recv(legacy)

    Client.close_tcp(legacy)
    {:ok, private_legacy} = Client.connect(port, "/v1/sync")
    private_legacy = hello(private_legacy, first)
    assert {:json, %{"type" => "welcome"} = welcome, private_legacy} = Client.recv(private_legacy)
    private_legacy = Client.acknowledge_recovery(private_legacy, welcome)
    private_legacy = recover(private_legacy)
    {:ok, _drained, private_legacy} = Client.drain(private_legacy)

    private_legacy =
      send_frame(private_legacy, %{
        "type" => "agent_private_send",
        "request_id" => "private-denied",
        "client_message_id" => UUID.generate(),
        "to_participant_id" => agent.participant_id,
        "text" => "hidden"
      })

    private_legacy = recv_protocol_error(private_legacy)

    Client.close_tcp(private_legacy)
    Client.close_tcp(agent_client)
  end

  test "entering never waits on cards: the snapshot follows the welcome from the mailbox", %{
    first: first
  } do
    state = %{agents: true, identity: first, observability: nil}
    assert SocketAgents.enter(state) == state
    assert_received {:agents_resync, :enter}
    assert SocketAgents.enter(%{agents: false}) == %{agents: false}
    refute_received {:agents_resync, _generation}
  end

  test "a participant enters the call while the cards snapshot times out, and cards follow once it recovers",
       %{
         port: port,
         first: first
       } do
    unlock = StuckDatabase.lock_table("sync_agent_cards")

    {:ok, client} = Client.connect(port, "/v1/sync?agents=1")
    client = hello(client, first)

    assert {:json, %{"type" => "welcome", "agents" => true} = welcome, client} =
             Client.recv(client)

    client = Client.acknowledge_recovery(client, welcome)
    client = recover(client)

    # The snapshot read times out after a second; the socket stays in the call instead of closing.
    Process.sleep(1_500)
    client = send_frame(client, %{"type" => "ping"})
    assert {:json, %{"type" => "pong"}, client} = recv_type(client, "pong")

    unlock.()
    # The retry runs every two seconds, so the snapshot lands within a few once the table is free.
    {snapshot, client} = agent_snapshot(client, 6_000)
    assert %{"type" => "agents_snapshot", "cards" => []} = snapshot
    Client.close_tcp(client)
  end

  test "a cards read that finds the database stuck holds the call for one try of two seconds", %{
    first: first
  } do
    state = %{agents: true, identity: first, observability: nil}

    for table <- ["sync_agent_cards", "sync_agent_card_responses", "sync_agent_private_messages"] do
      {held, result} = StuckDatabase.held(table, fn -> SocketAgents.resync(state, :enter) end)
      assert {:ok, %{agents_resync_failures: 1} = failed} = result
      assert held in 1_900..3_799, "#{table}: the read held the socket for #{held} ms"

      assert_receive {:agents_resync, :enter}, 2_100
      assert {:push, [{:text, snapshot}], _state} = SocketAgents.resync(failed, :enter)
      assert %{"type" => "agents_snapshot"} = JSON.decode!(snapshot)
    end

    assert :ok = Fanout.unsubscribe(first.episode)
  end

  test "a resync re-reads and pushes a fresh snapshot in the socket process", %{
    agent: agent,
    first: first,
    fixture: fixture
  } do
    input = %{
      "type" => "rating",
      "id" => "score",
      "label" => "Score",
      "scale" => 5,
      "required" => true
    }

    action = %{"id" => "submit", "label" => "Submit", "style" => "primary"}

    assert {:ok, %{"outcome" => "accepted"}} =
             AgentCards.send_card(agent, card(1, [first.participant_id], [input], [action]))

    state = %{agents: true, identity: first, observability: nil}

    assert {:push, [{:text, encoded}], resynced} = SocketAgents.resync(state, 0)
    assert Map.delete(resynced, :agents_card_revisions) == state
    assert resynced.agents_card_revisions == %{"card-1" => 1}
    snapshot = JSON.decode!(encoded)
    assert %{"type" => "agents_snapshot", "cards" => [%{"card_id" => "card-1"}]} = snapshot
    refute_received {:agents_resync, _generation}
    assert :ok = Fanout.unsubscribe(fixture.episode)
  end

  defp recv_type(client, type) do
    case Client.recv(client) do
      {:json, %{"type" => ^type} = frame, client} -> {:json, frame, client}
      {:json, _frame, client} -> recv_type(client, type)
    end
  end
end
