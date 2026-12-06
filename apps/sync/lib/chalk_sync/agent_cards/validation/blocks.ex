defmodule ChalkSync.AgentCards.Validation.Blocks do
  @moduledoc false

  @id ~r/\A[A-Za-z0-9_-]{1,64}\z/
  @input_types ["choices", "short_text", "rating"]

  def validate_list(blocks) when is_list(blocks) and length(blocks) in 1..24 do
    Enum.all?(blocks, &valid?/1)
  end

  def validate_list(_blocks), do: false

  def input?(%{"type" => type}), do: type in @input_types
  def input?(_block), do: false

  def input_ids(blocks), do: for(block <- blocks, input?(block), do: block["id"])

  defp valid?(%{"type" => "text"} = block) do
    valid_all?([
      keys(block, ["type", "text"], ["tone"]),
      text?(block["text"], 1, 2_000),
      absent_or(block, "tone", &(&1 in ["default", "muted", "heading"]))
    ])
  end

  defp valid?(%{"type" => "list"} = block) do
    valid_all?([
      keys(block, ["type", "style", "items"], []),
      block["style"] in ["bullet", "number"],
      string_list?(block["items"], 1, 20, 500)
    ])
  end

  defp valid?(%{"type" => "code"} = block) do
    valid_all?([
      keys(block, ["type", "code"], ["language"]),
      text?(block["code"], 1, 8_000),
      absent_or(block, "language", &text?(&1, 1, 32))
    ])
  end

  defp valid?(%{"type" => "timer"} = block) do
    valid_all?([
      keys(block, ["type", "ends_at"], ["label"]),
      iso_utc?(block["ends_at"]),
      absent_or(block, "label", &text?(&1, 1, 80))
    ])
  end

  # Image blocks stay in the contract, but Sync cannot yet prove attachment access.
  defp valid?(%{"type" => "image"}), do: false

  defp valid?(%{"type" => "choices"} = block) do
    valid_all?([
      keys(block, ["type", "id", "options", "multiple", "required"], ["label"]),
      id?(block["id"]),
      absent_or(block, "label", &text?(&1, 1, 200)),
      options?(block["options"]),
      is_boolean(block["multiple"]),
      is_boolean(block["required"])
    ])
  end

  defp valid?(%{"type" => "short_text"} = block) do
    valid_all?([
      keys(block, ["type", "id", "label", "max_length", "required"], ["placeholder"]),
      id?(block["id"]),
      text?(block["label"], 1, 200),
      absent_or(block, "placeholder", &text?(&1, 1, 120)),
      integer_between(block["max_length"], 1, 500),
      is_boolean(block["required"])
    ])
  end

  defp valid?(%{"type" => "rating"} = block) do
    valid_all?([
      keys(block, ["type", "id", "label", "scale", "required"], ["low_label", "high_label"]),
      id?(block["id"]),
      text?(block["label"], 1, 200),
      integer_between(block["scale"], 3, 10),
      absent_or(block, "low_label", &text?(&1, 1, 40)),
      absent_or(block, "high_label", &text?(&1, 1, 40)),
      is_boolean(block["required"])
    ])
  end

  defp valid?(_block), do: false

  defp options?(options) when is_list(options) and length(options) in 2..12 do
    Enum.all?(options, &valid_option?/1) and unique?(Enum.map(options, & &1["id"]))
  end

  defp options?(_options), do: false

  defp valid_option?(option) do
    valid_all?([
      keys(option, ["id", "label"], []),
      id?(option["id"]),
      text?(option["label"], 1, 80)
    ])
  end

  defp keys(map, required, optional) when is_map(map) do
    allowed = required ++ optional
    Enum.all?(required, &Map.has_key?(map, &1)) and Enum.all?(Map.keys(map), &(&1 in allowed))
  end

  defp keys(_map, _required, _optional), do: false

  defp id?(value), do: is_binary(value) and value =~ @id

  defp text?(value, minimum, maximum),
    do: is_binary(value) and length(String.codepoints(value)) in minimum..maximum

  defp string_list?(values, minimum, maximum, item_max) do
    is_list(values) and length(values) in minimum..maximum and
      Enum.all?(values, &text?(&1, 1, item_max))
  end

  defp absent_or(map, key, valid) do
    not Map.has_key?(map, key) or valid.(map[key])
  end

  defp integer_between(value, minimum, maximum),
    do: is_integer(value) and value in minimum..maximum

  defp iso_utc?(value) when is_binary(value) do
    String.ends_with?(value, "Z") and match?({:ok, _datetime, 0}, DateTime.from_iso8601(value))
  end

  defp iso_utc?(_value), do: false
  defp unique?(values), do: length(Enum.uniq(values)) == length(values)
  defp valid_all?(checks), do: Enum.all?(checks)
end
