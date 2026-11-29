defmodule ChalkSync.AgentCards.PrivateMessagesPostgresTest do
  use ChalkSync.AgentCards.SocketCase, async: false

  alias ChalkSync.AgentCards
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestWSClient, as: Client
  alias ChalkSync.UUID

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

  test "the episode private-message cap rejects the next send", %{
    port: port,
    connection: connection,
    fixture: fixture,
    agent: agent,
    first: first
  } do
    Postgrex.query!(
      connection,
      """
      insert into sync_agent_private_messages (
        tenant_id,space_id,episode_id,message_id,client_message_id,
        from_participant_id,to_participant_id,display_name,text,created_at
      )
      select $1,$2,$3,gen_random_uuid(),gen_random_uuid(),$4,$5,'Participant','x',now()
      from generate_series(1,5000)
      """,
      [
        UUID.dump!(fixture.episode.tenant_id),
        UUID.dump!(fixture.episode.space_id),
        UUID.dump!(fixture.episode.episode_id),
        UUID.dump!(first.participant_id),
        UUID.dump!(agent.participant_id)
      ]
    )

    {_agent_client, _} = session(port, "/v1/sync?agents=1", agent)
    {first_client, _} = session(port, "/v1/sync?agents=1", first)

    first_client =
      send_frame(first_client, %{
        "type" => "agent_private_send",
        "request_id" => "over-private-limit",
        "client_message_id" => UUID.generate(),
        "to_participant_id" => agent.participant_id,
        "text" => "one too many"
      })

    assert {:json,
            %{
              "type" => "agent_private_send_result",
              "outcome" => "rejected",
              "error_code" => "limit_exceeded"
            }, first_client} = recv_agent_frame(first_client)
  end
end
