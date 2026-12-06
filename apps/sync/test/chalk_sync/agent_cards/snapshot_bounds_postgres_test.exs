defmodule ChalkSync.AgentCards.SnapshotBoundsPostgresTest do
  use ChalkSync.AgentCards.SocketCase, async: false

  alias ChalkSync.AgentCards
  alias ChalkSync.AgentCards.Repository
  alias ChalkSync.UUID

  test "a snapshot carries at most 200 responses per card newest first", %{
    connection: connection,
    fixture: fixture,
    agent: agent
  } do
    card = %{
      "card_id" => "card-bounds",
      "revision" => 1,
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

    assert {:ok, %{"outcome" => "accepted"}} = AgentCards.send_card(agent, card)

    Postgrex.query!(
      connection,
      """
      with responders as (
        insert into participants (
          id,name,capabilities,tenant_id,space_id,episode_id,generation,status,role,joined_at
        )
        select gen_random_uuid(),'Responder','{sendChat}',$1,$2,$3,1,'active','collaborator',now()
        from generate_series(1,201)
        returning id
      ), numbered as (
        select id,row_number() over (order by id) as row from responders
      )
      insert into sync_agent_card_responses (
        tenant_id,space_id,episode_id,card_id,revision,responder_participant_id,
        action_id,values,created_at
      )
      select $1,$2,$3,'card-bounds',1,id,'submit','{"score":5}',
        now() + (row * interval '10 milliseconds')
      from numbered
      """,
      [
        UUID.dump!(fixture.episode.tenant_id),
        UUID.dump!(fixture.episode.space_id),
        UUID.dump!(fixture.episode.episode_id)
      ]
    )

    assert {:ok, snapshot} = Repository.snapshot(agent)
    responses = snapshot["responses"]
    assert length(responses) == 200

    timestamps = Enum.map(responses, & &1["created_at"])
    assert timestamps == Enum.sort(timestamps, :desc)
  end

  test "an early responder still recovers their own answer after 200 later ones", %{
    connection: connection,
    fixture: fixture,
    agent: agent,
    first: first
  } do
    assert {:ok, %{"outcome" => "accepted"}} =
             AgentCards.send_card(agent, rating_card("card-early"))

    assert {:ok, %{"outcome" => "accepted"}} =
             AgentCards.respond(first, %{
               "card_id" => "card-early",
               "revision" => 1,
               "action_id" => "submit",
               "values" => %{"score" => 4}
             })

    insert_responses(connection, fixture, "card-early", 201)

    assert {:ok, snapshot} = Repository.snapshot(first)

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

    assert {:ok, snapshot} = Repository.snapshot(first)
    assert byte_size(JSON.encode!(snapshot)) <= 1_048_576
    messages = snapshot["private_messages"]
    assert length(messages) in 1..199
    assert String.starts_with?(List.last(messages)["text"], "200-")
  end

  defp rating_card(card_id) do
    %{
      "card_id" => card_id,
      "revision" => 1,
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

  defp insert_responses(connection, fixture, card_id, count) do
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
      select $1,$2,$3,$4,1,id,'submit','{"score":5}',
        now() + interval '1 second' + (row * interval '10 milliseconds')
      from numbered
      """,
      [
        UUID.dump!(fixture.episode.tenant_id),
        UUID.dump!(fixture.episode.space_id),
        UUID.dump!(fixture.episode.episode_id),
        card_id,
        count
      ]
    )
  end
end
