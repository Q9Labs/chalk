defmodule ChalkSync.AgentCards.SnapshotBoundsPostgresTest do
  use ChalkSync.AgentCards.SocketCase, async: false

  alias ChalkSync.AgentCards
  alias ChalkSync.AgentCards.{Protocol, Repository}
  alias ChalkSync.TestWSClient, as: Client
  alias ChalkSync.UUID

  test "every answer survives closing the poll and the Agent and voter reconnecting", %{
    port: port,
    agent: agent,
    first: first
  } do
    assert {:ok, %{"outcome" => "accepted"}} = AgentCards.send_card(agent, poll("vote", 1))

    assert {:ok, %{"outcome" => "accepted"}} =
             AgentCards.respond(first, %{
               "card_id" => "vote",
               "revision" => 1,
               "action_id" => "submit",
               "values" => %{"score" => 4}
             })

    assert {:ok, %{"outcome" => "accepted"}} =
             AgentCards.send_card(agent, Map.put(poll("vote", 2), "state", "closed"))

    {agent_client, snapshot} = session(port, "/v1/sync?agents=1", agent)

    assert [%{"revision" => 1, "values" => %{"score" => 4}} = response] = snapshot["responses"]
    assert response["responder_participant_id"] == first.participant_id
    assert [%{"card_id" => "vote", "revision" => 2, "state" => "closed"}] = snapshot["cards"]

    {voter_client, voter_snapshot} = session(port, "/v1/sync?agents=1", first)
    assert [%{"revision" => 1, "values" => %{"score" => 4}}] = voter_snapshot["responses"]
    Client.close_tcp(agent_client)
    Client.close_tcp(voter_client)
  end

  test "answers to a replaced revision are not counted once the card closes", %{
    port: port,
    agent: agent,
    first: first
  } do
    assert {:ok, %{"outcome" => "accepted"}} = AgentCards.send_card(agent, poll("vote", 1))

    assert {:ok, %{"outcome" => "accepted"}} =
             AgentCards.respond(first, %{
               "card_id" => "vote",
               "revision" => 1,
               "action_id" => "submit",
               "values" => %{"score" => 4}
             })

    assert {:ok, %{"outcome" => "accepted"}} = AgentCards.send_card(agent, poll("vote", 2))

    assert {:ok, %{"outcome" => "accepted"}} =
             AgentCards.send_card(agent, Map.put(poll("vote", 3), "state", "closed"))

    {agent_client, agent_snapshot} = session(port, "/v1/sync?agents=1", agent)
    {first_client, first_snapshot} = session(port, "/v1/sync?agents=1", first)
    assert agent_snapshot["responses"] == []
    assert first_snapshot["responses"] == []
    Client.close_tcp(agent_client)
    Client.close_tcp(first_client)
  end

  test "a 300-respondent poll keeps every vote after it closes", %{
    connection: connection,
    fixture: fixture,
    agent: agent
  } do
    assert {:ok, %{"outcome" => "accepted"}} = AgentCards.send_card(agent, poll("big", 1))
    insert_responses(connection, fixture, "big", 300, ~s({"score":5}))

    assert {:ok, %{"outcome" => "accepted"}} =
             AgentCards.send_card(agent, Map.put(poll("big", 2), "state", "closed"))

    assert {:ok, [snapshot | rest], %{"big" => 2}} = Repository.snapshot(agent)
    assert rest == []
    assert length(snapshot["responses"]) == 300

    assert snapshot["responses"]
           |> Enum.map(& &1["responder_participant_id"])
           |> Enum.uniq()
           |> length() == 300
  end

  test "answers past the frame budget follow the snapshot instead of being dropped", %{
    connection: connection,
    fixture: fixture,
    agent: agent
  } do
    assert {:ok, %{"outcome" => "accepted"}} = AgentCards.send_card(agent, poll("long", 1))

    insert_responses(
      connection,
      fixture,
      "long",
      400,
      ~s({"note":"#{String.duplicate("x", 4_000)}"})
    )

    assert {:ok, [snapshot | rest], _revisions} = Repository.snapshot(agent)
    assert byte_size(JSON.encode!(snapshot)) <= 1_048_576
    assert rest != []
    assert Enum.all?([snapshot | rest], &Protocol.valid_server_frame?/1)
    assert Enum.all?(rest, &(&1["type"] == "agent_card_response"))
    assert length(snapshot["responses"]) + length(rest) == 400

    timestamps =
      Enum.map(snapshot["responses"] ++ Enum.map(rest, & &1["response"]), & &1["created_at"])

    assert timestamps == Enum.sort(timestamps)
  end

  test "a responder recovers only their own answer", %{
    connection: connection,
    fixture: fixture,
    agent: agent,
    first: first
  } do
    assert {:ok, %{"outcome" => "accepted"}} = AgentCards.send_card(agent, poll("early", 1))

    assert {:ok, %{"outcome" => "accepted"}} =
             AgentCards.respond(first, %{
               "card_id" => "early",
               "revision" => 1,
               "action_id" => "submit",
               "values" => %{"score" => 4}
             })

    insert_responses(connection, fixture, "early", 201, ~s({"score":5}))

    assert {:ok, [snapshot], _revisions} = Repository.snapshot(first)

    assert [%{"responder_participant_id" => responder, "values" => %{"score" => 4}}] =
             snapshot["responses"]

    assert responder == first.participant_id
  end

  test "a snapshot stays under the client frame limit and keeps the newest private messages", %{
    connection: connection,
    fixture: fixture,
    agent: agent,
    first: first
  } do
    Postgrex.query!(
      connection,
      """
      insert into sync_agent_private_messages (
        tenant_id,space_id,episode_id,message_id,client_message_id,from_participant_id,
        to_participant_id,display_name,text,created_at
      )
      select $1,$2,$3,gen_random_uuid(),gen_random_uuid(),$4,$5,'Agent',
        n::text || '-' || repeat('x', 12000),now() + (n * interval '10 milliseconds')
      from generate_series(1,200) n
      """,
      [
        UUID.dump!(fixture.episode.tenant_id),
        UUID.dump!(fixture.episode.space_id),
        UUID.dump!(fixture.episode.episode_id),
        UUID.dump!(agent.participant_id),
        UUID.dump!(first.participant_id)
      ]
    )

    assert {:ok, [snapshot], _revisions} = Repository.snapshot(first)
    assert byte_size(JSON.encode!(snapshot)) <= 1_048_576
    messages = snapshot["private_messages"]
    assert length(messages) in 1..199
    assert String.starts_with?(List.last(messages)["text"], "200-")
  end

  defp poll(card_id, revision) do
    %{
      "card_id" => card_id,
      "revision" => revision,
      "state" => "open",
      "audience" => nil,
      "responders" => nil,
      "blocks" => [
        %{
          "type" => "rating",
          "id" => "score",
          "label" => "Score",
          "scale" => 5,
          "required" => true
        }
      ],
      "actions" => [%{"id" => "submit", "label" => "Submit", "style" => "primary"}]
    }
  end

  defp insert_responses(connection, fixture, card_id, count, values) do
    Postgrex.query!(
      connection,
      """
      with responders as (
        insert into participants (
          id,name,capabilities,tenant_id,space_id,episode_id,generation,status,role,joined_at
        )
        select gen_random_uuid(),'Responder','{sendChat}',$1,$2,$3,1,'active','collaborator',now()
        from generate_series(1,$5::int)
        returning id
      ), numbered as (
        select id,row_number() over (order by id) as row from responders
      )
      insert into sync_agent_card_responses (
        tenant_id,space_id,episode_id,card_id,revision,responder_participant_id,
        action_id,values,created_at
      )
      select $1,$2,$3,$4,1,id,'submit',$6::text::jsonb,
        now() + interval '1 second' + (row * interval '10 milliseconds')
      from numbered
      """,
      [
        UUID.dump!(fixture.episode.tenant_id),
        UUID.dump!(fixture.episode.space_id),
        UUID.dump!(fixture.episode.episode_id),
        card_id,
        count,
        values
      ]
    )
  end
end
