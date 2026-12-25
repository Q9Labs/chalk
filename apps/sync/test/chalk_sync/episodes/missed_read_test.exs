defmodule ChalkSync.Episodes.MissedReadTest do
  # A read that finds no room in a busy database says nothing about the person it was for. They keep their socket,
  # and the Coordinator reads again.
  use ExUnit.Case, async: false

  alias ChalkSync.Episodes.Coordinator
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.Stateholder.Identity
  alias ChalkSync.Stateholder.Recovery
  alias ChalkSync.SyncPostgres
  alias ChalkSync.UUID

  @digest :binary.copy(<<1>>, 32)
  @head %{revision: 1, state_schema_version: 1, digest: @digest}
  @start %{revision: 0, state_schema_version: 1, digest: <<0::256>>}

  defmodule BusyStateholder do
    use Agent

    def start_link(failures),
      do: Agent.start_link(fn -> %{failures: failures, reads: 0} end, name: __MODULE__)

    def reads, do: Agent.get(__MODULE__, & &1.reads)

    def recover_episode(_episode, _cursor) do
      Agent.update(__MODULE__, &%{&1 | reads: &1.reads + 1})
      {:ok, %Recovery{mode: :up_to_date, head: head(), snapshot: nil, events: []}}
    end

    def recovery_page(_episode, _after_revision, _through_revision) do
      if Agent.get_and_update(__MODULE__, &read/1) > 0,
        do: {:retryable, :dependency_unavailable},
        else: {:ok, [event()]}
    end

    defp read(%{failures: failures, reads: reads}),
      do: {failures, %{failures: max(failures - 1, 0), reads: reads + 1}}

    defp head, do: %{revision: 1, state_schema_version: 1, digest: :binary.copy(<<1>>, 32)}

    defp event do
      %{
        event_id: UUID.generate(),
        name: "hand_raised",
        schema_version: 1,
        payload: %{"participant_id" => UUID.generate()},
        base_revision: 0,
        revision: 1,
        command_id: UUID.generate(),
        resulting_state_digest: :binary.copy(<<1>>, 32)
      }
    end
  end

  setup do
    previous = Application.get_env(:chalk_sync, :stateholder)
    Application.put_env(:chalk_sync, :stateholder, BusyStateholder)
    on_exit(fn -> SyncPostgres.restore_env(:stateholder, previous) end)
  end

  test "someone who comes back gets the page they missed" do
    coordinator = recovering(3)

    for _missed <- 1..3 do
      assert Coordinator.advance_recovery(coordinator) == :ok
      assert Coordinator.pop(coordinator) == :empty
      assert_receive {:sync_recovery_advance, ^coordinator}, 1_000
    end

    assert Coordinator.advance_recovery(coordinator) == :ok
    assert {:ok, page, false} = Coordinator.pop(coordinator)
    assert %{"type" => "replay_page", "last_revision" => 1} = JSON.decode!(page)
  end

  test "someone who comes back is sent away when the page stays missing for ten seconds" do
    coordinator = recovering(1_000)
    started = System.monotonic_time(:millisecond)

    assert advance_until_refused(coordinator) == {:error, :dependency_unavailable}
    assert (System.monotonic_time(:millisecond) - started) in 10_000..11_500
  end

  test "someone in the class stays and gets the event later" do
    start_supervised!({BusyStateholder, 2})
    {:ok, coordinator} = Coordinator.subscribe(identity(), @start)
    send(coordinator, :repair_now)

    assert_receive {:sync_outbound_ready, ^coordinator}, 2_000
    assert {:ok, event, false} = Coordinator.pop(coordinator)
    assert %{"revision" => 1} = JSON.decode!(event)
    refute_received {:sync_outbound_overflow, _reason, _revision}
  end

  test "a class that waits for its database reads once for everybody, and not for who has left" do
    start_supervised!({BusyStateholder, 1_000})
    identity = identity()
    {:ok, coordinator} = Coordinator.subscribe(identity, @start)
    others = for _person <- 1..20, do: spawn(fn -> Process.sleep(:infinity) end)
    for other <- others, do: {:ok, ^coordinator} = Coordinator.subscribe(identity, @start, other)

    # Everything that asked for a repair in the meantime is answered by one: the head, and the first missing page.
    :sys.suspend(coordinator)
    before = BusyStateholder.reads()
    for _event <- 1..50, do: send(coordinator, :repair_now)
    :sys.resume(coordinator)
    :sys.get_state(coordinator)
    assert BusyStateholder.reads() - before == 2

    for other <- others, do: Process.exit(other, :kill)
    assert Coordinator.pop(coordinator) == :empty
  end

  test "a page is not read for a socket that closed while it waited for its turn" do
    coordinator = recovering(0)
    socket = self()
    gone = spawn(fn -> Process.sleep(:infinity) end)
    recovery = recovery()

    {:ok, ^coordinator} =
      Coordinator.begin_recovery(:sys.get_state(coordinator) |> someone(), gone)

    :ok = Coordinator.activate_recovery(coordinator, recovery, gone)
    {:ok, _welcome, false} = Coordinator.pop(coordinator, gone)

    before = BusyStateholder.reads()
    :sys.suspend(coordinator)
    question = Task.async(fn -> Coordinator.advance_recovery(coordinator, gone) end)
    Process.sleep(50)
    Process.exit(gone, :kill)
    :sys.resume(coordinator)

    assert Task.await(question) == {:error, :socket_closed}
    assert BusyStateholder.reads() == before
    assert Coordinator.advance_recovery(coordinator, socket) == :ok
  end

  defp someone(state), do: state.sockets |> Map.values() |> hd() |> Map.fetch!(:identity)

  defp advance_until_refused(coordinator) do
    with :ok <- Coordinator.advance_recovery(coordinator) do
      assert_receive {:sync_recovery_advance, ^coordinator}, 1_000
      advance_until_refused(coordinator)
    end
  end

  defp recovery,
    do: %Recovery{mode: :replay, head: @head, snapshot: nil, events: [], replay_cursor: 0}

  defp recovering(failures) do
    start_supervised!({BusyStateholder, failures})
    {:ok, coordinator} = Coordinator.begin_recovery(identity())
    assert Coordinator.activate_recovery(coordinator, recovery()) == :ok
    assert {:ok, _welcome, false} = Coordinator.pop(coordinator)
    assert_receive {:sync_recovery_advance, ^coordinator}
    coordinator
  end

  defp identity do
    %Identity{
      episode: %EpisodeKey{
        tenant_id: UUID.generate(),
        space_id: UUID.generate(),
        episode_id: UUID.generate()
      },
      participant_id: UUID.generate(),
      participant_generation: 1
    }
  end
end
