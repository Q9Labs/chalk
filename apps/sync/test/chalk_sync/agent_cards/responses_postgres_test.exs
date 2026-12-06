defmodule ChalkSync.AgentCards.ResponsesPostgresTest do
  use ChalkSync.AgentCards.SocketCase, async: false

  alias ChalkSync.TestWSClient, as: Client

  test "responders outside the responder list are refused", %{
    port: port,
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

    assert {:json, %{"type" => "agent_card_send_result", "outcome" => "accepted"}, agent_client} =
             recv_agent_frame(agent_client)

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
end
