defmodule ChalkSync.AgentCards.CardsPostgresTest do
  use ChalkSync.AgentCards.SocketCase, async: false

  alias ChalkSync.TestWSClient, as: Client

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

    # Revision 3 asks afresh: the answer to revision 2 no longer counts, so the same person answers again.
    first_client =
      send_frame(first_client, %{response | "request_id" => "answer-3", "revision" => 3})

    assert {:json, %{"type" => "agent_card_respond_result", "outcome" => "accepted"},
            first_client} = recv_agent_type(first_client, "agent_card_respond_result")

    assert {:json, %{"type" => "agent_card_response", "response" => %{"revision" => 3}},
            agent_client} = recv_agent_frame(agent_client)

    assert {:json, %{"type" => "agent_card_response"}, first_client} =
             recv_agent_type(first_client, "agent_card_response")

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
    assert [%{"revision" => 3, "responder_participant_id" => responder}] = snapshot["responses"]
    assert responder == first.participant_id
    Client.close_tcp(reconnected)
    Client.close_tcp(second_client)
    {second_reconnected, second_snapshot} = session(port, "/v1/sync?agents=1", second)
    assert second_snapshot["cards"] == []
    assert second_snapshot["responses"] == []
    Client.close_tcp(second_reconnected)
    Client.close_tcp(agent_client)
  end
end
