defmodule ChalkSync.AgentCards.Validation do
  @moduledoc "Pure validation of agent card and response payloads."

  alias ChalkSync.AgentCards.Validation.Blocks

  @id ~r/\A[A-Za-z0-9_-]{1,64}\z/
  # Lowercase only: visibility compares against the canonical lowercase ids Sync gives each socket.
  @uuid ~r/\A[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z/
  @encoded_card_bytes 12_288

  def validate_card(card) when is_map(card) do
    checks = [
      keys(
        card,
        ["card_id", "revision", "state", "audience", "responders", "blocks", "actions"],
        ["title"]
      ),
      id?(card["card_id"]),
      positive_integer?(card["revision"]),
      card["state"] in ["open", "closed"],
      participants?(card["audience"], 1),
      participants?(card["responders"], 0),
      subset?(card["responders"], card["audience"]),
      absent_or(card, "title", &text?(&1, 1, 120)),
      Blocks.validate_list(card["blocks"]),
      actions?(card["actions"])
    ]

    if Enum.all?(checks) do
      blocks = card["blocks"]
      actions = card["actions"]

      if unique_ids?(blocks, actions) and actions_when_input?(blocks, actions) and
           encoded_size(card) == :ok do
        {:ok, card}
      else
        {:error, :invalid_payload}
      end
    else
      {:error, :invalid_payload}
    end
  end

  def validate_card(_card), do: {:error, :invalid_payload}

  def validate_response_input(input) when is_map(input) do
    checks = [
      keys(input, ["card_id", "revision", "action_id", "values"], []),
      id?(input["card_id"]),
      positive_integer?(input["revision"]),
      id?(input["action_id"]),
      plain_map?(input["values"]),
      is_map(input["values"]) and Enum.all?(input["values"], fn {key, _value} -> id?(key) end)
    ]

    if Enum.all?(checks), do: {:ok, input}, else: {:error, :invalid_payload}
  end

  def validate_response_input(_input), do: {:error, :invalid_payload}

  def validate_response_values(card, action_id, values) when is_map(card) and is_map(values) do
    inputs = Enum.filter(card["blocks"] || [], &Blocks.input?/1)
    action? = Enum.any?(card["actions"] || [], &(&1["id"] == action_id))
    valid_inputs? = Enum.all?(inputs, &valid_input_value(&1, values))
    known_keys? = Enum.all?(Map.keys(values), fn key -> Enum.any?(inputs, &(&1["id"] == key)) end)

    if action? and valid_inputs? and known_keys?, do: :ok, else: {:error, :invalid_payload}
  end

  def identical_agent_fields?(stored, input) when is_map(stored) and is_map(input) do
    fields = [
      "card_id",
      "revision",
      "state",
      "audience",
      "responders",
      "title",
      "blocks",
      "actions"
    ]

    Enum.all?(fields, &(Map.get(stored, &1, :missing) == Map.get(input, &1, :missing)))
  end

  def visible_to?(card, participant_id) do
    card["sender_participant_id"] == participant_id or is_nil(card["audience"]) or
      participant_id in (card["audience"] || [])
  end

  def responder?(card, participant_id) do
    case card["responders"] do
      nil -> is_nil(card["audience"]) or participant_id in (card["audience"] || [])
      responders -> participant_id in responders
    end
  end

  def encoded_size(card) do
    if byte_size(JSON.encode!(card)) <= @encoded_card_bytes,
      do: :ok,
      else: {:error, :invalid_payload}
  end

  defp valid_input_value(%{"type" => "choices", "id" => id, "options" => options} = block, values) do
    case Map.fetch(values, id) do
      :error -> not block["required"]
      {:ok, value} -> choices_value?(value, options, block)
    end
  end

  defp valid_input_value(
         %{"type" => "short_text", "id" => id, "max_length" => max} = block,
         values
       ) do
    case Map.fetch(values, id) do
      :error -> not block["required"]
      {:ok, value} -> is_binary(value) and length(String.codepoints(value)) <= max
    end
  end

  defp valid_input_value(%{"type" => "rating", "id" => id, "scale" => scale} = block, values) do
    case Map.fetch(values, id) do
      :error -> not block["required"]
      {:ok, value} -> is_integer(value) and value in 1..scale
    end
  end

  defp choices_value?(value, options, block) when is_list(value) do
    allowed = Enum.map(options, & &1["id"])

    Enum.all?([
      value != [] or not block["required"],
      unique?(value),
      Enum.all?(value, &(&1 in allowed)),
      block["multiple"] or length(value) == 1
    ])
  end

  defp choices_value?(_value, _options, _block), do: false

  defp keys(map, required, optional) when is_map(map) do
    allowed = required ++ optional
    Enum.all?(required, &Map.has_key?(map, &1)) and Enum.all?(Map.keys(map), &(&1 in allowed))
  end

  defp keys(_map, _required, _optional), do: false

  defp participants?(nil, _minimum), do: true

  defp participants?(values, minimum) when is_list(values) do
    length(values) in minimum..50 and unique?(values) and Enum.all?(values, &uuid?/1)
  end

  defp participants?(_values, _minimum), do: false

  defp subset?(nil, _audience), do: true
  defp subset?(_responders, nil), do: true

  defp subset?(responders, audience) when is_list(responders) and is_list(audience),
    do: Enum.all?(responders, &(&1 in audience))

  defp subset?(_responders, _audience), do: false

  defp actions?(actions) when is_list(actions) and length(actions) <= 3,
    do: Enum.all?(actions, &action?/1)

  defp actions?(_actions), do: false

  defp action?(action) do
    Enum.all?([
      keys(action, ["id", "label", "style"], []),
      id?(action["id"]),
      text?(action["label"], 1, 40),
      action["style"] in ["primary", "secondary", "danger"]
    ])
  end

  defp unique_ids?(blocks, actions) do
    ids = Enum.map(actions, & &1["id"]) ++ Blocks.input_ids(blocks)
    unique?(ids)
  end

  defp actions_when_input?(blocks, actions),
    do: actions != [] or not Enum.any?(blocks, &Blocks.input?/1)

  defp absent_or(map, key, valid), do: not Map.has_key?(map, key) or valid.(map[key])
  defp id?(value), do: is_binary(value) and value =~ @id
  defp uuid?(value), do: is_binary(value) and value =~ @uuid
  defp positive_integer?(value), do: is_integer(value) and value >= 1

  defp text?(value, minimum, maximum),
    do: is_binary(value) and length(String.codepoints(value)) in minimum..maximum

  defp unique?(values), do: length(Enum.uniq(values)) == length(values)
  defp plain_map?(value), do: is_map(value) and not is_struct(value)
end
