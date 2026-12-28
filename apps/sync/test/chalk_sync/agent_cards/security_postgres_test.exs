defmodule ChalkSync.AgentCards.SecurityPostgresTest do
  use ChalkSync.AgentCards.SocketCase, async: false

  alias ChalkSync.AgentCards.Fanout
  alias ChalkSync.AgentCards.Fanout.PostgresNotifications
  alias ChalkSync.Database.Listener
  alias ChalkSync.UUID

  test "removed participants do not receive null-audience cards", %{
    port: port,
    connection: connection,
    fixture: fixture,
    agent: agent,
    first: first,
    owner: owner
  } do
    {agent_client, _} = session(port, "/v1/sync?agents=1", agent)
    {first_client, _} = session(port, "/v1/sync?agents=1", first)
    {owner_client, _} = session(port, "/v1/sync?agents=1", owner)

    Postgrex.query!(
      connection,
      "update participants set status='left' where tenant_id=$1 and episode_id=$2 and id=$3",
      [
        UUID.dump!(fixture.episode.tenant_id),
        UUID.dump!(fixture.episode.episode_id),
        UUID.dump!(first.participant_id)
      ]
    )

    agent_client = send_card_frame(agent_client, agent, 1, nil)
    assert {:json, %{"type" => "agent_card"}, owner_client} = recv_agent_frame(owner_client)
    assert_no_agent_frame(first_client)

    assert {:json, %{"type" => "agent_card"}, agent_client} =
             recv_agent_type(agent_client, "agent_card")
  end

  test "narrowing an audience revokes the hidden card and hides its state", %{
    port: port,
    agent: agent,
    first: first,
    second: second
  } do
    {agent_client, _} = session(port, "/v1/sync?agents=1", agent)
    {first_client, _} = session(port, "/v1/sync?agents=1", first)
    {_second_client, _} = session(port, "/v1/sync?agents=1", second)

    agent_client = send_card_frame(agent_client, agent, 1, nil)

    assert {:json, %{"type" => "agent_card", "card" => %{"revision" => 1}}, first_client} =
             recv_agent_frame(first_client)

    assert {:json, %{"type" => "agent_card_send_result", "outcome" => "accepted"}, agent_client} =
             recv_agent_type(agent_client, "agent_card_send_result")

    revision2 = card(2, [second.participant_id], text_blocks())

    agent_client =
      send_frame(agent_client, %{
        "type" => "agent_card_send",
        "request_id" => "narrow",
        "card" => revision2
      })

    assert {:json, %{"type" => "agent_card_revoked", "card_id" => "card-1"}, first_client} =
             recv_agent_frame(first_client)

    first_client =
      send_frame(first_client, %{
        "type" => "agent_card_respond",
        "request_id" => "hidden-answer",
        "card_id" => "card-1",
        "revision" => 2,
        "action_id" => "submit",
        "values" => %{}
      })

    assert {:json,
            %{
              "type" => "agent_card_respond_result",
              "outcome" => "rejected",
              "error_code" => "card_not_found"
            }, first_client} = recv_agent_frame(first_client)
  end

  test "visible non-responders get capability denied before state or revision rules", %{
    port: port,
    agent: agent,
    first: first,
    second: second
  } do
    {agent_client, _} = session(port, "/v1/sync?agents=1", agent)
    {first_client, _} = session(port, "/v1/sync?agents=1", first)
    {_second_client, _} = session(port, "/v1/sync?agents=1", second)

    input = %{
      "type" => "rating",
      "id" => "score",
      "label" => "Score",
      "scale" => 5,
      "required" => true
    }

    action = %{"id" => "submit", "label" => "Submit", "style" => "primary"}

    card =
      card(1, [first.participant_id, second.participant_id], [input], [action])
      |> Map.put("responders", [second.participant_id])

    agent_client =
      send_frame(agent_client, %{
        "type" => "agent_card_send",
        "request_id" => "send",
        "card" => card
      })

    assert {:json, %{"type" => "agent_card_send_result", "outcome" => "accepted"}, agent_client} =
             recv_agent_type(agent_client, "agent_card_send_result")

    assert {:json, %{"type" => "agent_card"}, first_client} =
             recv_agent_type(first_client, "agent_card")

    first_client = respond_frame(first_client, 1)

    assert {:json,
            %{
              "type" => "agent_card_respond_result",
              "outcome" => "rejected",
              "error_code" => "capability_denied"
            }, first_client} = recv_agent_frame(first_client)

    closed =
      card(2, [second.participant_id], [input], [action])
      |> Map.put("state", "closed")
      |> Map.put("responders", [second.participant_id])

    agent_client =
      send_frame(agent_client, %{
        "type" => "agent_card_send",
        "request_id" => "close",
        "card" => closed
      })

    assert {:json, %{"type" => "agent_card_send_result", "outcome" => "accepted"}, agent_client} =
             recv_agent_type(agent_client, "agent_card_send_result")

    assert {:json, %{"type" => "agent_card_revoked"}, first_client} =
             recv_agent_type(first_client, "agent_card_revoked")

    first_client = respond_frame(first_client, 2)

    assert {:json,
            %{
              "type" => "agent_card_respond_result",
              "outcome" => "rejected",
              "error_code" => "card_not_found"
            }, first_client} = recv_agent_frame(first_client)
  end

  test "a card id cannot be overwritten by another agent", %{
    port: port,
    connection: connection,
    fixture: fixture,
    agent: agent,
    first: first
  } do
    make_agent(connection, fixture.episode.tenant_id, first.participant_id)
    {agent_client, _} = session(port, "/v1/sync?agents=1", agent)
    {first_client, _} = session(port, "/v1/sync?agents=1", first)

    agent_client = send_card_frame(agent_client, agent, 1, nil)

    assert {:json, %{"type" => "agent_card"}, agent_client} =
             recv_agent_type(agent_client, "agent_card")

    assert {:json, %{"type" => "agent_card"}, first_client} = recv_agent_frame(first_client)

    first_client = send_card_frame(first_client, first, 2, nil)

    assert {:json,
            %{
              "type" => "agent_card_send_result",
              "outcome" => "rejected",
              "error_code" => "capability_denied"
            }, first_client} = recv_agent_frame(first_client)

    [[sender, revision]] =
      Postgrex.query!(
        connection,
        "select sender_participant_id,revision from sync_agent_cards where tenant_id=$1 and episode_id=$2 and card_id='card-1'",
        [UUID.dump!(fixture.episode.tenant_id), UUID.dump!(fixture.episode.episode_id)]
      ).rows

    assert UUID.load!(sender) == agent.participant_id
    assert revision == 1
  end

  test "listener resyncs subscribers and stale card frames are dropped", %{
    port: port,
    fixture: fixture,
    agent: agent,
    first: first
  } do
    {agent_client, _} = session(port, "/v1/sync?agents=1", agent)
    {first_client, _} = session(port, "/v1/sync?agents=1", first)
    agent_client = send_card_frame(agent_client, agent, 1, nil)

    assert {:json, %{"type" => "agent_card_send_result", "outcome" => "accepted"}, agent_client} =
             recv_agent_type(agent_client, "agent_card_send_result")

    assert {:json, %{"type" => "agent_card"}, first_client} = recv_agent_frame(first_client)

    PostgresNotifications.handle_info({Listener, :ready}, [])

    {snapshot, first_client} = agent_snapshot(first_client)
    assert [%{"revision" => 1}] = snapshot["cards"]

    stale = card(1, nil, text_blocks()) |> Map.put("sender_participant_id", agent.participant_id)

    Fanout.deliver_card(
      Fanout,
      fixture.episode,
      stale,
      %{"had_previous" => false},
      MapSet.new([first.participant_id])
    )

    assert_no_agent_frame(first_client)
  end

  test "maximum combining-character private text passes the database bound", %{
    port: port,
    agent: agent,
    first: first
  } do
    {_agent_client, _} = session(port, "/v1/sync?agents=1", agent)
    {first_client, _} = session(port, "/v1/sync?agents=1", first)
    text = String.duplicate("e\u0301", 4_000)

    first_client =
      send_frame(first_client, %{
        "type" => "agent_private_send",
        "request_id" => "combining",
        "client_message_id" => UUID.generate(),
        "to_participant_id" => agent.participant_id,
        "text" => text
      })

    assert {:json,
            %{
              "type" => "agent_private_send_result",
              "outcome" => "accepted",
              "message" => %{"text" => ^text}
            }, first_client} = recv_agent_frame(first_client)
  end

  defp send_card_frame(client, _sender, revision, audience) do
    send_frame(client, %{
      "type" => "agent_card_send",
      "request_id" => "send-#{revision}-#{System.unique_integer([:positive])}",
      "card" => card(revision, audience && Enum.map(audience, & &1), text_blocks())
    })
  end

  defp respond_frame(client, revision) do
    send_frame(client, %{
      "type" => "agent_card_respond",
      "request_id" => "answer-#{revision}",
      "card_id" => "card-1",
      "revision" => revision,
      "action_id" => "submit",
      "values" => %{"score" => 5}
    })
  end

  defp make_agent(connection, tenant_id, participant_id) do
    identity_id = UUID.generate()

    Postgrex.query!(
      connection,
      "insert into identities (id, tenant_id, kind, external_id, display_name) values ($1,$2,'agent',$3,'Agent')",
      [UUID.dump!(identity_id), UUID.dump!(tenant_id), "test-#{identity_id}"]
    )

    Postgrex.query!(
      connection,
      "update participants set identity_id=$1 where id=$2",
      [UUID.dump!(identity_id), UUID.dump!(participant_id)]
    )
  end
end
