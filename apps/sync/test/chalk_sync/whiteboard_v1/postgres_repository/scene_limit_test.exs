defmodule ChalkSync.WhiteboardV1.PostgresRepositorySceneLimitTest do
  use ChalkSync.WhiteboardV1.PostgresRepositoryCase, async: false

  alias ChalkSync.Contract.GeneratedWhiteboardV1
  alias ChalkSync.WhiteboardV1.Episode
  alias ChalkSync.WhiteboardV1.PostgresRepository

  @scene_max_bytes GeneratedWhiteboardV1.limits()["sceneJsonMaxBytes"]

  test "refuses an update that would grow the scene past its byte limit and keeps the scene", %{
    host: host
  } do
    assert {:ok, %{scene_id: scene_id}} = PostgresRepository.connect(host)

    assert {:ok, %{revision: 1}} =
             PostgresRepository.commit_update(host, update(scene_id, 1, [element("small", 1, 1)]))

    # Each element stays under the 16 KiB row limit; together they pass the scene limit.
    large = Enum.map(1..(div(@scene_max_bytes, 15_000) + 1), &large_element/1)
    assert Enum.sum(Enum.map(large, &(&1 |> JSON.encode!() |> byte_size()))) > @scene_max_bytes

    assert {:error, :scene_full} =
             PostgresRepository.commit_update(host, update(scene_id, 2, large))

    # The refused update rolled back, so the scene, its revision and its receipts are unchanged.
    assert {:ok, %{revision: 1, elements: [%{"id" => "small"}]}} =
             PostgresRepository.snapshot(host)

    # Fill the scene to just under its limit: it commits, and one snapshot still carries all of it.
    room = @scene_max_bytes - (element("small", 1, 1) |> JSON.encode!() |> byte_size())

    {fits, _used} =
      Enum.flat_map_reduce(large, 0, fn element, used ->
        used = used + (element |> JSON.encode!() |> byte_size())
        if used <= room, do: {[element], used}, else: {:halt, used}
      end)

    assert {:ok, %{outcome: :committed, revision: 2}} =
             PostgresRepository.commit_update(host, update(scene_id, 3, fits))

    assert {:ok, pages, _presentation} = Episode.snapshot(host, "whiteboard-snapshot-0001")
    assert pages |> Enum.flat_map(& &1["elements"]) |> length() == length(fits) + 1
  end

  defp update(scene_id, sequence, elements) do
    %{
      operation_id:
        "whiteboard-update-#{String.pad_leading(Integer.to_string(sequence), 4, "0")}",
      scene_id: scene_id,
      elements: elements
    }
  end

  defp large_element(index) do
    "large-#{index}"
    |> element(1, 1)
    |> Map.put("index", "a#{String.pad_leading(Integer.to_string(index), 4, "0")}")
    |> Map.put("payload", %{"text" => String.duplicate("x", 15_000)})
  end
end
