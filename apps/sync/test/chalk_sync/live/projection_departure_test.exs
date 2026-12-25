defmodule ChalkSync.Live.ProjectionDepartureTest do
  @moduledoc "What the presence projection sends, and what it keeps, when people leave and rejoin."
  use ExUnit.Case, async: true

  alias ChalkSync.Live.Projection
  alias ChalkSync.UUID

  test "a departure is one bare event, and later snapshots never contain that seat" do
    [ada, bo, cy] = seats = for _ <- 1..3, do: seat()
    {:ok, projection, snapshot} = Projection.replace(:presence, seats, now_ms: 0)

    assert {:ok, projection, [event]} =
             Projection.reconcile(projection, [ada, cy], now_ms: 1_000)

    # Only the fields every SDK requires. Anything more could be read as the seat of a later rejoin.
    assert event == %{
             "type" => "projection_event",
             "stream" => "presence",
             "projection_id" => snapshot["projection_id"],
             "sequence" => 1,
             "item" => departed(bo)
           }

    assert {:ok, projection, []} = Projection.reconcile(projection, [ada, cy], now_ms: 2_000)

    assert {:ok, _projection, [%{"type" => "projection_snapshot", "items" => items}]} =
             Projection.reconcile(projection, [ada, cy], now_ms: 30_000)

    assert items == [ada, cy]
  end

  test "someone who rejoins after leaving is a new seat on the next sequence" do
    [ada, bo, cy] = seats = for _ <- 1..3, do: seat()
    {:ok, projection, _snapshot} = Projection.replace(:presence, seats, now_ms: 0)
    {:ok, projection, [_gone]} = Projection.reconcile(projection, [ada, cy], now_ms: 1)

    back = %{seat(bo["participant_id"]) | "admission_revision" => 9, "device_type" => "phone"}

    assert {:ok, _projection, [%{"sequence" => 2, "item" => ^back}]} =
             Projection.reconcile(projection, [ada, back, cy], now_ms: 2)
  end

  test "someone who left and rejoined between two reads is never shown as gone" do
    [ada, bo] = seats = for _ <- 1..2, do: seat()
    {:ok, projection, _snapshot} = Projection.replace(:presence, seats, now_ms: 0)
    back = %{seat(bo["participant_id"]) | "admission_revision" => 9}

    assert {:ok, _projection, [%{"sequence" => 1, "item" => ^back}]} =
             Projection.reconcile(projection, [ada, back], now_ms: 1)
  end

  test "a held departure sends nothing, goes out later, and is never in a snapshot" do
    [ada, bo, cy] = seats = for _ <- 1..3, do: seat()
    {:ok, projection, _snapshot} = Projection.replace(:presence, seats, now_ms: 0)
    cy = %{cy | "state" => "disconnected"}
    gone = departed(bo)

    assert {:ok, projection, [%{"sequence" => 1, "item" => ^cy}]} =
             Projection.reconcile(projection, [ada, cy], now_ms: 1, hold_departures: true)

    assert {:ok, _projection, [%{"sequence" => 2, "item" => ^gone}]} =
             Projection.reconcile(projection, [ada, cy], now_ms: 2)

    assert {:ok, _projection, [%{"type" => "projection_snapshot", "items" => [^ada, ^cy]}]} =
             Projection.reconcile(projection, [ada, cy], now_ms: 30_000, hold_departures: true)
  end

  test "when more people left than stay, one snapshot replaces an event for each" do
    [ada | _rest] = seats = for _ <- 1..4, do: seat()
    {:ok, projection, _snapshot} = Projection.replace(:presence, seats, now_ms: 0)

    assert {:ok, projection, [%{"type" => "projection_snapshot", "items" => [^ada]}]} =
             Projection.reconcile(projection, [ada], now_ms: 1)

    assert {:ok, _projection, [%{"type" => "projection_snapshot", "items" => []}]} =
             Projection.reconcile(projection, [], now_ms: 2)
  end

  defp seat(participant_id \\ UUID.generate()) do
    %{
      "participant_id" => participant_id,
      "state" => "connected",
      "speaking" => false,
      "active_speaker" => false,
      "admission_revision" => 1,
      "identity_id" => UUID.generate(),
      "device_type" => "computer",
      "focus_app_state" => "active"
    }
  end

  defp departed(seat) do
    %{
      "participant_id" => seat["participant_id"],
      "state" => "disconnected",
      "speaking" => false,
      "active_speaker" => false
    }
  end
end
