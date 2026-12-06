defmodule ChalkSync.AgentCards.DeliveryFaultsPostgresTest do
  use ChalkSync.AgentCards.SocketCase, async: false

  alias ChalkSync.TestWSClient, as: Client
  alias ChalkSync.UUID

  defmodule FaultyReader do
    @moduledoc "Reads committed agents rows like the Repository, except for one injected fault."
    alias ChalkSync.AgentCards.Repository

    def inject(fault), do: :persistent_term.put(__MODULE__, fault)

    def read_private_message(episode, message_id) do
      if :persistent_term.get(__MODULE__, nil) == :private_read_timeout do
        inject(nil)
        {:retryable, :dependency_unavailable}
      else
        Repository.read_private_message(episode, message_id)
      end
    end

    def active_participants(episode) do
      if :persistent_term.get(__MODULE__, nil) == :slow_membership, do: Process.sleep(2_500)
      Repository.active_participants(episode)
    end

    defdelegate read_card(episode, card_id), to: Repository
    defdelegate read_response(episode, card_id, revision, responder_id), to: Repository
  end

  @moduletag notifications_reader: FaultyReader

  setup do
    on_exit(fn -> FaultyReader.inject(nil) end)
  end

  test "a notification read that times out once still reaches the recipient on the same socket",
       %{
         port: port,
         agent: agent,
         first: first
       } do
    {agent_client, _} = session(port, "/v1/sync?agents=1", agent)
    {first_client, _} = session(port, "/v1/sync?agents=1", first)
    FaultyReader.inject(:private_read_timeout)

    first_client =
      send_frame(first_client, %{
        "type" => "agent_private_send",
        "request_id" => "private-timeout",
        "client_message_id" => UUID.generate(),
        "to_participant_id" => agent.participant_id,
        "text" => "are you there?"
      })

    assert {:json, %{"outcome" => "accepted"}, first_client} =
             recv_agent_type(first_client, "agent_private_send_result")

    {snapshot, agent_client} = agent_snapshot(agent_client, 4_000)
    assert [%{"text" => "are you there?"}] = snapshot["private_messages"]
    assert :persistent_term.get(FaultyReader) == nil

    Client.close_tcp(agent_client)
    Client.close_tcp(first_client)
  end

  test "slow membership reads never cost the sender its ack or its socket", %{
    port: port,
    agent: agent,
    first: first
  } do
    {agent_client, _} = session(port, "/v1/sync?agents=1", agent)
    {first_client, _} = session(port, "/v1/sync?agents=1", first)
    FaultyReader.inject(:slow_membership)

    agent_client =
      send_frame(agent_client, %{
        "type" => "agent_card_send",
        "request_id" => "send-1",
        "card" => card(1, nil, text_blocks())
      })

    assert {:json, %{"outcome" => "accepted", "revision" => 1}, agent_client} =
             recv_agent_type(agent_client, "agent_card_send_result")

    agent_client =
      send_frame(agent_client, %{
        "type" => "agent_card_send",
        "request_id" => "send-2",
        "card" => card(2, nil, text_blocks())
      })

    assert {:json, %{"outcome" => "accepted", "revision" => 2}, agent_client} =
             recv_agent_type(agent_client, "agent_card_send_result")

    first_client = recv_card(first_client, 2)

    Client.close_tcp(agent_client)
    Client.close_tcp(first_client)
  end

  defp recv_card(client, revision) do
    case Client.recv(client, 8_000) do
      {:json, %{"type" => "agent_card", "card" => %{"revision" => ^revision}}, client} -> client
      {:json, _frame, client} -> recv_card(client, revision)
    end
  end
end
