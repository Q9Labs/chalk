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
end
