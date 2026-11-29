defmodule ChalkSync.AgentCards.Validation do
  @moduledoc "Pure validation of agent card and response payloads."

  @id ~r/\A[A-Za-z0-9_-]{1,64}\z/
  @uuid ~r/\A[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z/i
  @input_types ["choices", "short_text", "rating"]
  @encoded_card_bytes 12_288

  def validate_card(card) when is_map(card) do
    with :ok <-
           keys(
             card,
             ["card_id", "revision", "state", "audience", "responders", "blocks", "actions"],
             ["title"]
           ),
         :ok <- id(card["card_id"]),
         :ok <- positive_integer(card["revision"]),
         :ok <- one_of(card["state"], ["open", "closed"]),
         :ok <- participants(card["audience"], 1),
         :ok <- participants(card["responders"], 0),
         :ok <- subset(card["responders"], card["audience"]),
         :ok <- optional_text(card, "title", 1, 120),
         {:ok, blocks} <- blocks(card["blocks"]),
         {:ok, actions} <- actions(card["actions"]),
         :ok <- unique_ids(blocks, actions),
         :ok <- actions_when_input(blocks, actions),
         :ok <- encoded_size(card) do
      {:ok, card}
    else
      _ -> {:error, :invalid_payload}
    end
  end

  def validate_card(_card), do: {:error, :invalid_payload}

  def validate_response_input(input) when is_map(input) do
    with :ok <- keys(input, ["card_id", "revision", "action_id", "values"], []),
         :ok <- id(input["card_id"]),
         :ok <- positive_integer(input["revision"]),
         :ok <- id(input["action_id"]),
         true <- is_map(input["values"]) and not is_struct(input["values"]),
         true <- Enum.all?(input["values"], fn {key, _value} -> is_binary(key) and key =~ @id end) do
      {:ok, input}
    else
      _ -> {:error, :invalid_payload}
    end
  end

  def validate_response_input(_input), do: {:error, :invalid_payload}

  def validate_response_values(card, action_id, values) when is_map(card) and is_map(values) do
    actions = Map.get(card, "actions", [])
    blocks = Map.get(card, "blocks", [])

    with true <- Enum.any?(actions, &(&1["id"] == action_id)),
         inputs <- Enum.filter(blocks, &(&1["type"] in @input_types)),
         true <- Enum.all?(inputs, fn block -> valid_input_value(block, values) end),
         true <- Enum.all?(Map.keys(values), fn key -> Enum.any?(inputs, &(&1["id"] == key)) end) do
      :ok
    else
      _ -> {:error, :invalid_payload}
    end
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

    Enum.all?(fields, fn field ->
      Map.get(stored, field, :missing) == Map.get(input, field, :missing)
    end)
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

  defp keys(map, required, optional) do
    allowed = required ++ optional

    if Enum.all?(required, &Map.has_key?(map, &1)) and Enum.all?(Map.keys(map), &(&1 in allowed)),
      do: :ok,
      else: {:error, :invalid_payload}
  end

  defp id(value),
    do: if(is_binary(value) and value =~ @id, do: :ok, else: {:error, :invalid_payload})

  defp positive_integer(value),
    do: if(is_integer(value) and value >= 1, do: :ok, else: {:error, :invalid_payload})

  defp one_of(value, values), do: if(value in values, do: :ok, else: {:error, :invalid_payload})

  defp participants(nil, _minimum), do: :ok

  defp participants(values, minimum) when is_list(values) do
    valid =
      length(values) in minimum..50 and length(Enum.uniq(values)) == length(values) and
        Enum.all?(values, &(is_binary(&1) and &1 =~ @uuid))

    if valid, do: :ok, else: {:error, :invalid_payload}
  end

  defp participants(_values, _minimum), do: {:error, :invalid_payload}

  defp subset(nil, _audience), do: :ok
  defp subset(_responders, nil), do: :ok

  defp subset(responders, audience) when is_list(responders) and is_list(audience) do
    if Enum.all?(responders, &(&1 in audience)), do: :ok, else: {:error, :invalid_payload}
  end

  defp subset(_responders, _audience), do: {:error, :invalid_payload}

  defp blocks(blocks) when is_list(blocks) and length(blocks) in 1..24 do
    if Enum.all?(blocks, &(block(&1) == :ok)), do: {:ok, blocks}, else: {:error, :invalid_payload}
  end

  defp blocks(_blocks), do: {:error, :invalid_payload}

  defp actions(actions) when is_list(actions) and length(actions) <= 3 do
    valid =
      Enum.all?(actions, fn action ->
        keys(action, ["id", "label", "style"], []) == :ok and is_binary(action["id"]) and
          action["id"] =~ @id and
          text?(action["label"], 1, 40) and action["style"] in ["primary", "secondary", "danger"]
      end)

    if valid, do: {:ok, actions}, else: {:error, :invalid_payload}
  end

  defp actions(_actions), do: {:error, :invalid_payload}

  defp block(%{"type" => "text"} = block) do
    with :ok <- keys(block, ["type", "text"], ["tone"]),
         true <- text?(block["text"], 1, 2000),
         true <- is_nil(block["tone"]) or block["tone"] in ["default", "muted", "heading"] do
      :ok
    else
      _ -> {:error, :invalid_payload}
    end
  end

  defp block(%{"type" => "list"} = block) do
    valid =
      keys(block, ["type", "style", "items"], []) == :ok and
        block["style"] in ["bullet", "number"] and
        is_list(block["items"]) and length(block["items"]) in 1..20 and
        Enum.all?(block["items"], &text?(&1, 1, 500))

    if valid, do: :ok, else: {:error, :invalid_payload}
  end

  defp block(%{"type" => "code"} = block) do
    valid =
      keys(block, ["type", "code"], ["language"]) == :ok and text?(block["code"], 1, 8_000) and
        (not Map.has_key?(block, "language") or text?(block["language"], 1, 32))

    if valid, do: :ok, else: {:error, :invalid_payload}
  end

  defp block(%{"type" => "timer"} = block) do
    valid =
      keys(block, ["type", "ends_at"], ["label"]) == :ok and iso_utc?(block["ends_at"]) and
        (not Map.has_key?(block, "label") or text?(block["label"], 1, 80))

    if valid, do: :ok, else: {:error, :invalid_payload}
  end

  defp block(%{"type" => "image"}), do: {:error, :invalid_payload}

  # credo:disable-for-next-line Credo.Check.Refactor.CyclomaticComplexity - one clause validates one contract variant
  defp block(%{"type" => "choices"} = block) do
    valid =
      keys(block, ["type", "id", "options", "multiple", "required"], ["label"]) == :ok and
        is_binary(block["id"]) and block["id"] =~ @id and is_boolean(block["multiple"]) and
        is_boolean(block["required"]) and
        (not Map.has_key?(block, "label") or text?(block["label"], 1, 200)) and
        choice_options?(block["options"])

    if valid, do: :ok, else: {:error, :invalid_payload}
  end

  # credo:disable-for-next-line Credo.Check.Refactor.CyclomaticComplexity - one clause validates one contract variant
  defp block(%{"type" => "short_text"} = block) do
    valid =
      keys(block, ["type", "id", "label", "max_length", "required"], ["placeholder"]) == :ok and
        is_binary(block["id"]) and block["id"] =~ @id and text?(block["label"], 1, 200) and
        is_boolean(block["required"]) and
        is_integer(block["max_length"]) and block["max_length"] in 1..500 and
        (not Map.has_key?(block, "placeholder") or text?(block["placeholder"], 1, 120))

    if valid, do: :ok, else: {:error, :invalid_payload}
  end

  defp block(%{"type" => "rating"} = block) do
    valid =
      keys(block, ["type", "id", "label", "scale", "required"], ["low_label", "high_label"]) ==
        :ok and
        is_binary(block["id"]) and block["id"] =~ @id and text?(block["label"], 1, 200) and
        is_integer(block["scale"]) and
        block["scale"] in 3..10 and is_boolean(block["required"]) and
        (not Map.has_key?(block, "low_label") or text?(block["low_label"], 1, 40)) and
        (not Map.has_key?(block, "high_label") or text?(block["high_label"], 1, 40))

    if valid, do: :ok, else: {:error, :invalid_payload}
  end

  defp block(_block), do: {:error, :invalid_payload}

  defp choice_options?(options) do
    is_list(options) and length(options) in 2..12 and
      Enum.all?(options, fn option ->
        keys(option, ["id", "label"], []) == :ok and is_binary(option["id"]) and
          option["id"] =~ @id and
          text?(option["label"], 1, 80)
      end) and length(Enum.uniq(Enum.map(options, & &1["id"]))) == length(options)
  end

  defp unique_ids(blocks, actions) do
    ids =
      Enum.map(actions, & &1["id"]) ++
        Enum.flat_map(blocks, fn block ->
          if block["type"] in @input_types, do: [block["id"]], else: []
        end)

    if length(Enum.uniq(ids)) == length(ids), do: :ok, else: {:error, :invalid_payload}
  end

  defp actions_when_input(blocks, actions) do
    if Enum.any?(blocks, &(&1["type"] in @input_types)) and actions == [],
      do: {:error, :invalid_payload},
      else: :ok
  end

  defp valid_input_value(%{"type" => "choices", "id" => id, "options" => options} = block, values) do
    required? = block["required"]

    case Map.fetch(values, id) do
      :error ->
        not required?

      {:ok, value} when is_list(value) ->
        allowed = Enum.map(options, & &1["id"])
        present? = value != [] or not required?

        present? and length(Enum.uniq(value)) == length(value) and
          Enum.all?(value, &(&1 in allowed)) and
          (block["multiple"] or length(value) == 1)

      {:ok, _value} ->
        false
    end
  end

  defp valid_input_value(
         %{"type" => "short_text", "id" => id, "max_length" => max} = block,
         values
       ) do
    case Map.fetch(values, id) do
      :error -> not block["required"]
      {:ok, value} -> is_binary(value) and scalars(value) <= max
    end
  end

  defp valid_input_value(%{"type" => "rating", "id" => id, "scale" => scale} = block, values) do
    case Map.fetch(values, id) do
      :error -> not block["required"]
      {:ok, value} -> is_integer(value) and value in 1..scale
    end
  end

  defp optional_text(map, key, minimum, maximum) do
    if not Map.has_key?(map, key) or text?(map[key], minimum, maximum),
      do: :ok,
      else: {:error, :invalid_payload}
  end

  defp text?(value, minimum, maximum), do: is_binary(value) and scalars(value) in minimum..maximum
  defp scalars(value), do: length(String.codepoints(value))

  defp iso_utc?(value) when is_binary(value) do
    String.ends_with?(value, "Z") and match?({:ok, _datetime, 0}, DateTime.from_iso8601(value))
  end

  defp iso_utc?(_value), do: false
end
