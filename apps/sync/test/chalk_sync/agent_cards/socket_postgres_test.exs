defmodule ChalkSync.AgentCards.SocketPostgresTest do
  use ChalkSync.ServerCase, async: false

  alias ChalkSync.AgentCards
  alias ChalkSync.AgentCards.Fanout
  alias ChalkSync.AgentCards.Fanout.PostgresNotifications
  alias ChalkSync.Auth.DevTokenVerifier
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.TestWSClient, as: Client
  alias ChalkSync.Transport.Socket.Agents, as: SocketAgents
  alias ChalkSync.UUID

  @database_url System.get_env("CHALK_SYNC_TEST_DATABASE_URL") ||
                  System.get_env("CHALK_DATABASE_URL")

  setup_all do
    connections = SyncPostgres.start_connections(@database_url, 4)

    previous =
      for key <- [:stateholder, :database_connections],
          into: %{},
          do: {key, Application.get_env(:chalk_sync, key)}

    Application.put_env(:chalk_sync, :stateholder, Postgres)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))

    {:ok, notifications} =
      PostgresNotifications.start_link(url: @database_url, sync_connect: true)

    on_exit(fn ->
      for {key, value} <- previous, do: ChalkSync.SyncPostgres.restore_env(key, value)
      TestProcess.stop(notifications)
      for pid <- connections, do: TestProcess.stop(pid)
    end)

    {:ok, connection: hd(connections)}
  end

  setup %{connection: connection} do
    fixture =
      SyncPostgres.seed_episode(connection, 4, %{}, %{
        participants: [
          %{role: "owner"},
          %{role: "collaborator", identity_kind: "agent"},
          %{role: "collaborator"},
          %{role: "collaborator"}
        ]
      })

    on_exit(fn -> SyncPostgres.cleanup(connection, fixture.episode) end)
    [owner, agent, first, second] = fixture.identities
    {:ok, fixture: fixture, owner: owner, agent: agent, first: first, second: second}
  end

  test "audience, snapshots, responses, capabilities and revision rules", %{
    port: port,
    agent: agent,
    first: first,
    second: second
  } do
    {agent_client, snapshot} = session(port, "/v1/sync?agents=1", agent)
    assert snapshot["cards"] == []
    {first_client, snapshot} = session(port, "/v1/sync?agents=1", first)
    assert snapshot["cards"] == []
    {second_client, snapshot} = session(port, "/v1/sync?agents=1", second)
    assert snapshot["cards"] == []

    card = card(1, [first.participant_id], text_blocks())

    agent_client =
      send_frame(agent_client, %{
        "type" => "agent_card_send",
        "request_id" => "send-1",
        "card" => card
      })

    assert {:json,
            %{
              "type" => "agent_card_send_result",
              "outcome" => "accepted",
              "card_id" => "card-1",
              "revision" => 1
            }, agent_client} = recv_agent_frame(agent_client)

    assert {:json, %{"type" => "agent_card"}, agent_client} = recv_agent_frame(agent_client)

    assert {:json, %{"type" => "agent_card", "card" => stored}, first_client} =
             recv_agent_frame(first_client)

    assert stored["sender_participant_id"] == agent.participant_id
    assert stored["revision"] == 1
    assert_no_agent_frame(second_client)

    # A person with sendChat is still not an agent.
    first_client =
      send_frame(first_client, %{
        "type" => "agent_card_send",
        "request_id" => "send-person",
        "card" => card
      })

    assert {:json,
            %{
              "type" => "agent_card_send_result",
              "outcome" => "rejected",
              "error_code" => "capability_denied"
            }, first_client} = recv_agent_frame(first_client)

    # Revision 2 adds an input and action, replaces revision 1 for viewers, and accepts one answer.
    input = %{
      "type" => "rating",
      "id" => "score",
      "label" => "Score",
      "scale" => 5,
      "required" => true
    }

    action = %{"id" => "submit", "label" => "Submit", "style" => "primary"}
    revision2 = card(2, [first.participant_id], [input], [action])

    agent_client =
      send_frame(agent_client, %{
        "type" => "agent_card_send",
        "request_id" => "send-2",
        "card" => revision2
      })

    assert {:json,
            %{"type" => "agent_card_send_result", "outcome" => "accepted", "revision" => 2},
            agent_client} = recv_agent_frame(agent_client)

    assert {:json, %{"type" => "agent_card"}, agent_client} = recv_agent_frame(agent_client)

    assert {:json, %{"type" => "agent_card", "card" => %{"revision" => 2}}, first_client} =
             recv_agent_frame(first_client)

    response = %{
      "type" => "agent_card_respond",
      "request_id" => "answer-1",
      "card_id" => "card-1",
      "revision" => 2,
      "action_id" => "submit",
      "values" => %{"score" => 5}
    }

    first_client = send_frame(first_client, response)

    assert {:json, %{"type" => "agent_card_respond_result", "outcome" => "accepted"},
            first_client} = recv_agent_frame(first_client)

    assert {:json,
            %{
              "type" => "agent_card_response",
              "response" => %{"responder_participant_id" => responder}
            }, agent_client} = recv_agent_frame(agent_client)

    assert responder == first.participant_id

    assert {:json, %{"type" => "agent_card_response"}, first_client} =
             recv_agent_frame(first_client)

    assert_no_agent_frame(second_client)

    first_client = send_frame(first_client, response)

    assert {:json,
            %{
              "type" => "agent_card_respond_result",
              "outcome" => "rejected",
              "error_code" => "already_responded"
            }, first_client} = recv_agent_frame(first_client)

    revision3 = card(3, [first.participant_id], [input], [action])

    agent_client =
      send_frame(agent_client, %{
        "type" => "agent_card_send",
        "request_id" => "send-3",
        "card" => revision3
      })

    assert {:json,
            %{"type" => "agent_card_send_result", "outcome" => "accepted", "revision" => 3},
            agent_client} = recv_agent_frame(agent_client)

    assert {:json, %{"type" => "agent_card"}, agent_client} = recv_agent_frame(agent_client)

    assert {:json, %{"type" => "agent_card", "card" => %{"revision" => 3}}, first_client} =
             recv_agent_frame(first_client)

    first_client = send_frame(first_client, response)

    assert {:json,
            %{
              "type" => "agent_card_respond_result",
              "outcome" => "rejected",
              "error_code" => "card_stale"
            }, first_client} = recv_agent_frame(first_client)

    closed = %{revision3 | "revision" => 4, "state" => "closed"}

    agent_client =
      send_frame(agent_client, %{
        "type" => "agent_card_send",
        "request_id" => "send-4",
        "card" => closed
      })

    assert {:json,
            %{"type" => "agent_card_send_result", "outcome" => "accepted", "revision" => 4},
            agent_client} = recv_agent_frame(agent_client)

    assert {:json, %{"type" => "agent_card"}, agent_client} = recv_agent_frame(agent_client)

    assert {:json, %{"type" => "agent_card", "card" => %{"revision" => 4, "state" => "closed"}},
            first_client} = recv_agent_frame(first_client)

    closed_answer = %{response | "request_id" => "answer-closed", "revision" => 4}
    first_client = send_frame(first_client, closed_answer)

    assert {:json,
            %{
              "type" => "agent_card_respond_result",
              "outcome" => "rejected",
              "error_code" => "card_closed"
            }, first_client} = recv_agent_frame(first_client)

    lower = %{closed | "revision" => 3}

    agent_client =
      send_frame(agent_client, %{
        "type" => "agent_card_send",
        "request_id" => "send-lower",
        "card" => lower
      })

    assert {:json,
            %{
              "type" => "agent_card_send_result",
              "outcome" => "rejected",
              "error_code" => "card_revision_conflict"
            }, agent_client} = recv_agent_frame(agent_client)

    agent_client =
      send_frame(agent_client, %{
        "type" => "agent_card_send",
        "request_id" => "send-same",
        "card" => closed
      })

    assert {:json,
            %{"type" => "agent_card_send_result", "outcome" => "accepted", "revision" => 4},
            agent_client} = recv_agent_frame(agent_client)

    # Reconnecting restores visible state: the first participant sees the card and response, the second sees neither.
    Client.close_tcp(first_client)
    {reconnected, snapshot} = session(port, "/v1/sync?agents=1", first)
    assert [%{"card_id" => "card-1", "revision" => 4, "state" => "closed"}] = snapshot["cards"]
    assert snapshot["responses"] == []
    Client.close_tcp(reconnected)
    Client.close_tcp(second_client)
    {second_reconnected, second_snapshot} = session(port, "/v1/sync?agents=1", second)
    assert second_snapshot["cards"] == []
    assert second_snapshot["responses"] == []
    Client.close_tcp(second_reconnected)
    Client.close_tcp(agent_client)
  end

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

  test "unsupported participants and responders outside the responder list", %{
    port: port,
    owner: owner,
    agent: agent,
    first: first,
    second: second
  } do
    {agent_client, _snapshot} = session(port, "/v1/sync?agents=1", agent)
    {first_client, _snapshot} = session(port, "/v1/sync?agents=1", first)

    {:ok, legacy} = Client.connect(port, "/v1/sync")
    legacy = hello(legacy, second)
    assert {:json, %{"type" => "welcome"} = welcome, legacy} = Client.recv(legacy)
    legacy = Client.acknowledge_recovery(legacy, welcome)
    legacy = recover(legacy)
    {:ok, _drained, legacy} = Client.drain(legacy)

    input = %{
      "type" => "rating",
      "id" => "score",
      "label" => "Score",
      "scale" => 5,
      "required" => true
    }

    action = %{"id" => "submit", "label" => "Submit", "style" => "primary"}

    addressed = %{
      card(1, nil, [input], [action])
      | "responders" => [second.participant_id]
    }

    agent_client =
      send_frame(agent_client, %{
        "type" => "agent_card_send",
        "request_id" => "send-targeted",
        "card" => addressed
      })

    assert {:json,
            %{
              "type" => "agent_card_send_result",
              "outcome" => "accepted",
              "unsupported_participant_ids" => unsupported
            }, agent_client} = recv_agent_frame(agent_client)

    assert Enum.sort(unsupported) == Enum.sort([owner.participant_id, second.participant_id])

    first_client =
      send_frame(first_client, %{
        "type" => "agent_card_respond",
        "request_id" => "answer-outside",
        "card_id" => "card-1",
        "revision" => 1,
        "action_id" => "submit",
        "values" => %{"score" => 4}
      })

    assert {:json,
            %{
              "type" => "agent_card_respond_result",
              "outcome" => "rejected",
              "error_code" => "capability_denied"
            }, first_client} = recv_agent_frame(first_client)

    Client.close_tcp(agent_client)
    Client.close_tcp(first_client)
    Client.close_tcp(legacy)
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
    assert {:ok, ^state, [{:text, encoded}]} = SocketAgents.enter(state)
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

    assert {:push, {:text, encoded}, ^state} = SocketAgents.resync(state, 0)
    snapshot = JSON.decode!(encoded)
    assert %{"type" => "agents_snapshot", "cards" => [%{"card_id" => "card-1"}]} = snapshot
    refute_received {:agents_resync, _generation}
    assert :ok = Fanout.unsubscribe(fixture.episode)
  end

  test "private messages stay between a person and an agent", %{
    port: port,
    connection: connection,
    fixture: fixture,
    owner: owner,
    agent: agent,
    first: first,
    second: second
  } do
    {agent_client, _} = session(port, "/v1/sync?agents=1", agent)
    {first_client, _} = session(port, "/v1/sync?agents=1", first)
    {second_client, second_snapshot} = session(port, "/v1/sync?agents=1", second)
    {owner_client, owner_snapshot} = session(port, "/v1/sync?agents=1", owner)

    [[before_count]] =
      Postgrex.query!(
        connection,
        "select count(*) from sync_chat_messages where tenant_id=$1 and space_id=$2",
        [UUID.dump!(fixture.episode.tenant_id), UUID.dump!(fixture.episode.space_id)]
      ).rows

    client_id = UUID.generate()

    first_client =
      send_frame(first_client, %{
        "type" => "agent_private_send",
        "request_id" => "private-1",
        "client_message_id" => client_id,
        "to_participant_id" => agent.participant_id,
        "text" => "private question"
      })

    assert {:json, first_private_frame, first_client} = recv_agent_frame(first_client)
    assert {:json, second_private_frame, first_client} = recv_agent_frame(first_client)
    private_frames = [first_private_frame, second_private_frame]

    assert %{
             "type" => "agent_private_send_result",
             "outcome" => "accepted",
             "recipient_unsupported" => false
           } = Enum.find(private_frames, &(&1["type"] == "agent_private_send_result"))

    assert %{"type" => "agent_private_message", "message" => message} =
             Enum.find(private_frames, &(&1["type"] == "agent_private_message"))

    assert message["from_participant_id"] == first.participant_id

    assert {:json, %{"type" => "agent_private_message", "message" => ^message}, agent_client} =
             recv_agent_frame(agent_client)

    assert_no_agent_frame(second_client)
    assert_no_agent_frame(owner_client)

    reply_id = UUID.generate()

    agent_client =
      send_frame(agent_client, %{
        "type" => "agent_private_send",
        "request_id" => "private-reply",
        "client_message_id" => reply_id,
        "to_participant_id" => first.participant_id,
        "text" => "private answer"
      })

    assert {:json, first_reply_frame, agent_client} = recv_agent_frame(agent_client)
    assert {:json, second_reply_frame, agent_client} = recv_agent_frame(agent_client)
    reply_frames = [first_reply_frame, second_reply_frame]

    assert %{"type" => "agent_private_send_result", "outcome" => "accepted"} =
             Enum.find(reply_frames, &(&1["type"] == "agent_private_send_result"))

    assert %{"type" => "agent_private_message", "message" => reply} =
             Enum.find(reply_frames, &(&1["type"] == "agent_private_message"))

    assert {:json, %{"type" => "agent_private_message", "message" => ^reply}, first_client} =
             recv_agent_frame(first_client)

    assert_no_agent_frame(second_client)
    assert_no_agent_frame(owner_client)

    first_client =
      send_frame(first_client, %{
        "type" => "agent_private_send",
        "request_id" => "private-again",
        "client_message_id" => client_id,
        "to_participant_id" => agent.participant_id,
        "text" => "private question"
      })

    assert {:json,
            %{
              "type" => "agent_private_send_result",
              "outcome" => "accepted",
              "message" => ^message
            }, first_client} = recv_agent_frame(first_client)

    first_client =
      send_frame(first_client, %{
        "type" => "agent_private_send",
        "request_id" => "private-conflict",
        "client_message_id" => client_id,
        "to_participant_id" => agent.participant_id,
        "text" => "different"
      })

    assert {:json,
            %{
              "type" => "agent_private_send_result",
              "outcome" => "rejected",
              "error_code" => "invalid_payload"
            }, first_client} = recv_agent_frame(first_client)

    first_client =
      send_frame(first_client, %{
        "type" => "agent_private_send",
        "request_id" => "private-person",
        "client_message_id" => UUID.generate(),
        "to_participant_id" => second.participant_id,
        "text" => "not allowed"
      })

    assert {:json,
            %{
              "type" => "agent_private_send_result",
              "outcome" => "rejected",
              "error_code" => "capability_denied"
            }, first_client} = recv_agent_frame(first_client)

    other = SyncPostgres.seed_episode(connection, 1)
    on_exit(fn -> SyncPostgres.cleanup(connection, other.episode) end)
    [outsider] = other.identities

    first_client =
      send_frame(first_client, %{
        "type" => "agent_private_send",
        "request_id" => "private-outsider",
        "client_message_id" => UUID.generate(),
        "to_participant_id" => outsider.participant_id,
        "text" => "wrong episode"
      })

    assert {:json,
            %{
              "type" => "agent_private_send_result",
              "outcome" => "rejected",
              "error_code" => "recipient_not_found"
            }, first_client} = recv_agent_frame(first_client)

    Client.close_tcp(first_client)
    {first_again, first_snapshot} = session(port, "/v1/sync?agents=1", first)

    assert Enum.map(first_snapshot["private_messages"], & &1["message_id"]) == [
             message["message_id"],
             reply["message_id"]
           ]

    Client.close_tcp(agent_client)
    {agent_again, agent_snapshot} = session(port, "/v1/sync?agents=1", agent)

    assert Enum.map(agent_snapshot["private_messages"], & &1["message_id"]) == [
             message["message_id"],
             reply["message_id"]
           ]

    Client.close_tcp(second_client)
    Client.close_tcp(owner_client)
    {second_again, second_later_snapshot} = session(port, "/v1/sync?agents=1", second)
    {owner_again, owner_later_snapshot} = session(port, "/v1/sync?agents=1", owner)
    assert second_snapshot["private_messages"] == []
    assert owner_snapshot["private_messages"] == []
    assert second_later_snapshot["private_messages"] == []
    assert owner_later_snapshot["private_messages"] == []
    Client.close_tcp(second_again)
    Client.close_tcp(owner_again)

    [[after_count]] =
      Postgrex.query!(
        connection,
        "select count(*) from sync_chat_messages where tenant_id=$1 and space_id=$2",
        [UUID.dump!(fixture.episode.tenant_id), UUID.dump!(fixture.episode.space_id)]
      ).rows

    assert after_count == before_count

    agent_again =
      send_frame(agent_again, %{
        "type" => "agent_private_send",
        "request_id" => "private-offline",
        "client_message_id" => UUID.generate(),
        "to_participant_id" => second.participant_id,
        "text" => "offline"
      })

    assert {:json,
            %{
              "type" => "agent_private_send_result",
              "outcome" => "accepted",
              "recipient_unsupported" => true
            }, agent_again} = recv_agent_frame(agent_again)

    for _ <- 1..20 do
      assert {:ok, %{"outcome" => "accepted"}} =
               AgentCards.send_private(second, %{
                 "client_message_id" => UUID.generate(),
                 "to_participant_id" => agent.participant_id,
                 "text" => "rate"
               })
    end

    assert {:ok, %{"outcome" => "rejected", "error_code" => "rate_limited"}} =
             AgentCards.send_private(second, %{
               "client_message_id" => UUID.generate(),
               "to_participant_id" => agent.participant_id,
               "text" => "rate"
             })

    Postgrex.query!(
      connection,
      "update episodes set status='ended', ended_at=now() where tenant_id=$1 and id=$2",
      [UUID.dump!(fixture.episode.tenant_id), UUID.dump!(fixture.episode.episode_id)]
    )

    assert {:ok, %{"outcome" => "rejected", "error_code" => "episode_ended"}} =
             AgentCards.send_private(first, %{
               "client_message_id" => UUID.generate(),
               "to_participant_id" => agent.participant_id,
               "text" => "too late"
             })

    Client.close_tcp(first_again)
    Client.close_tcp(agent_again)
    Client.close_tcp(owner_client)
  end

  defp text_blocks, do: [%{"type" => "text", "text" => "hello"}]

  defp card(revision, audience, blocks, actions \\ []) do
    %{
      "card_id" => "card-1",
      "revision" => revision,
      "state" => "open",
      "audience" => audience,
      "responders" => nil,
      "blocks" => blocks,
      "actions" => actions
    }
  end

  defp session(port, path, identity) do
    {:ok, client} = Client.connect(port, path)
    client = hello(client, identity)

    assert {:json, %{"type" => "welcome", "agents" => true} = welcome, client} =
             Client.recv(client)

    client = Client.acknowledge_recovery(client, welcome)
    client = recover(client)
    {snapshot, client} = agent_snapshot(client)
    {:ok, _drained, client} = Client.drain(client)
    {client, snapshot}
  end

  defp hello(client, identity),
    do:
      Client.send_json(client, %{
        "type" => "hello",
        "protocol" => 1,
        "token" => token(identity),
        "streams" =>
          Map.new(["control", "media", "presence", "requests"], &{&1, %{"cursor" => nil}})
      })

  defp recover(client) do
    case Client.recv(client) do
      {:json, %{"type" => "recovery_complete"}, client} -> client
      {:json, _frame, client} -> recover(client)
    end
  end

  defp assert_no_agent_frame(client) do
    case Client.recv(client, 150) do
      {:error, :timeout} -> :ok
      {:json, %{"type" => "agent_" <> _rest}, _client} -> flunk("unexpected agents frame")
      {:json, _frame, client} -> assert_no_agent_frame(client)
    end
  end

  defp recv_protocol_error(client) do
    case Client.recv(client) do
      {:json, %{"type" => "error", "code" => "protocol_error"}, client} -> client
      {:json, _frame, client} -> recv_protocol_error(client)
    end
  end

  defp recv_agent_frame(client) do
    case Client.recv(client) do
      {:json, %{"type" => "agent_" <> _rest} = frame, client} -> {:json, frame, client}
      {:json, _frame, client} -> recv_agent_frame(client)
    end
  end

  defp agent_snapshot(client) do
    case Client.recv(client) do
      {:json, %{"type" => "agents_snapshot"} = snapshot, client} -> {snapshot, client}
      {:json, _frame, client} -> agent_snapshot(client)
    end
  end

  defp send_frame(client, frame), do: Client.send_json(client, frame)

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
