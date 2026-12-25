defmodule ChalkSync.WhiteboardV1.SilentConnectionTest do
  # The class shares one connection. A board whose answer got stuck on the way held it for up to 15 seconds.
  use ChalkSync.WhiteboardV1.PostgresRepositoryCase, async: false

  alias ChalkSync.StuckDatabase
  alias ChalkSync.WhiteboardV1.PostgresRepository

  test "a board gives the connection back after three seconds, and the class goes on", %{
    host: host
  } do
    {:ok, _scene} = PostgresRepository.connect(host)
    read = fn -> PostgresRepository.snapshot(host) end

    {{held, board}, {after_that, next_board}} = StuckDatabase.silent(read, read)

    assert held in 2_500..4_500
    assert {:ok, %{elements: []}} = board
    assert {:ok, %{elements: []}} = next_board
    assert after_that < 2_000
  end

  test "a stroke that was saved although its answer was lost is there once when the board sends it again",
       %{host: host} do
    {:ok, %{scene_id: scene_id}} = PostgresRepository.connect(host)

    stroke = %{
      operation_id: "whiteboard-stroke-0001",
      scene_id: scene_id,
      elements: [element("stroke-1", 1, 20)]
    }

    draw = fn -> PostgresRepository.commit_update(host, stroke) end
    {{held, lost}, {_again, answer}} = StuckDatabase.silent(draw, draw, :commit)

    assert lost == {:retryable, :storage_unavailable}
    assert held in 2_500..4_500
    assert {:ok, %{outcome: :duplicate, revision: 1}} = answer

    assert {:ok, %{revision: 1, elements: [%{"id" => "stroke-1"}]}} =
             PostgresRepository.snapshot(host)

    assert {:ok, [%{revision: 1}]} = PostgresRepository.read_after(host, scene_id, 0)
  end

  test "a stroke that was cut before it was saved is there once too", %{host: host} do
    {:ok, %{scene_id: scene_id}} = PostgresRepository.connect(host)

    stroke = %{
      operation_id: "whiteboard-stroke-0002",
      scene_id: scene_id,
      elements: [element("stroke-2", 1, 20)]
    }

    unlock = StuckDatabase.lock_table("sync_whiteboard_elements")

    held =
      try do
        PostgresRepository.commit_update(host, stroke)
      after
        unlock.()
      end

    assert {:retryable, _busy} = held
    assert {:ok, %{revision: 0, elements: []}} = PostgresRepository.snapshot(host)

    assert {:ok, %{outcome: :committed, revision: 1}} =
             PostgresRepository.commit_update(host, stroke)

    assert {:ok, %{revision: 1, elements: [%{"id" => "stroke-2"}]}} =
             PostgresRepository.snapshot(host)
  end
end
