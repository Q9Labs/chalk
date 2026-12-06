defmodule ChalkSync.AgentCards.FanoutTest do
  use ExUnit.Case, async: false

  alias ChalkSync.AgentCards.Fanout
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.UUID

  test "mailbox overflow coalesces dropped live frames into one resync notice" do
    episode = %EpisodeKey{
      tenant_id: UUID.generate(),
      space_id: UUID.generate(),
      episode_id: UUID.generate()
    }

    {:ok, blocked} =
      Task.start(fn ->
        receive do
          :stop -> :ok
        end
      end)

    for _ <- 1..128, do: send(blocked, :occupied)
    participant = UUID.generate()
    assert :ok = Fanout.subscribe(Fanout, episode, participant, blocked)
    active = MapSet.new([participant])

    card = %{
      "card_id" => "card-1",
      "revision" => 1,
      "sender_participant_id" => UUID.generate(),
      "audience" => nil
    }

    Fanout.deliver_card(Fanout, episode, card, %{}, active)
    Fanout.deliver_card(Fanout, episode, %{card | "revision" => 2}, %{}, active)
    :sys.get_state(Fanout)

    {:messages, messages} = Process.info(blocked, :messages)
    resyncs = Enum.filter(messages, &match?({:agents_resync, _generation}, &1))
    frames = Enum.filter(messages, &match?({:agents_frame, _frame}, &1))
    assert length(resyncs) == 1
    assert frames == []

    send(blocked, :stop)
    assert :ok = Fanout.unsubscribe(Fanout, episode, blocked)
  end
end
