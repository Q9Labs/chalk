defmodule ChalkSync.AgentCards.NegotiationPostgresTest do
  use ChalkSync.AgentCards.SocketCase, async: false

  alias ChalkSync.AgentCards
  alias ChalkSync.AgentCards.Fanout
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

  test "the entry snapshot is pushed before a live frame already queued in the socket mailbox", %{
    first: first,
    fixture: fixture
  } do
    assert :ok = Fanout.subscribe(fixture.episode, first.participant_id)

    queued = %{
      "type" => "agent_card",
      "card" => %{"card_id" => "queued", "revision" => 99}
    }

    send(self(), {:agents_frame, queued})

    state = %{agents: true, identity: first, observability: nil}
    assert {:ok, entered, [{:text, encoded}]} = SocketAgents.enter(state)
    assert Map.delete(entered, :agents_card_revisions) == state
    assert entered.agents_card_revisions == %{}
    assert %{"type" => "agents_snapshot", "cards" => []} = JSON.decode!(encoded)
    assert_received {:agents_frame, ^queued}
    assert :ok = Fanout.unsubscribe(fixture.episode)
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

    assert :ok = Fanout.subscribe(fixture.episode, first.participant_id)
    state = %{agents: true, identity: first, observability: nil}

    assert {:push, {:text, encoded}, resynced} = SocketAgents.resync(state, 0)
    assert Map.delete(resynced, :agents_card_revisions) == state
    assert resynced.agents_card_revisions == %{"card-1" => 1}
    snapshot = JSON.decode!(encoded)
    assert %{"type" => "agents_snapshot", "cards" => [%{"card_id" => "card-1"}]} = snapshot
    refute_received {:agents_resync, _generation}
    assert :ok = Fanout.unsubscribe(fixture.episode)
  end
end
