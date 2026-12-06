defmodule ChalkSync.AgentCards.ValidationTest do
  use ExUnit.Case, async: true
  alias ChalkSync.AgentCards.Validation

  @a "11111111-1111-4111-8111-111111111111"
  @b "22222222-2222-4222-8222-222222222222"

  defp card(blocks \\ [%{"type" => "text", "text" => "hello"}], actions \\ []) do
    %{
      "card_id" => "card-1",
      "revision" => 1,
      "state" => "open",
      "audience" => nil,
      "responders" => nil,
      "blocks" => blocks,
      "actions" => actions
    }
  end

  test "accepts every display block shape and input blocks with actions" do
    blocks = [
      %{"type" => "text", "text" => "hello", "tone" => "muted"},
      %{"type" => "list", "style" => "bullet", "items" => ["one"]},
      %{"type" => "code", "code" => "1 + 1", "language" => "elixir"},
      %{"type" => "timer", "ends_at" => "2026-11-29T12:00:00Z"},
      %{
        "type" => "choices",
        "id" => "choice",
        "options" => [%{"id" => "yes", "label" => "Yes"}, %{"id" => "no", "label" => "No"}],
        "multiple" => false,
        "required" => true
      },
      %{
        "type" => "short_text",
        "id" => "note",
        "label" => "Note",
        "max_length" => 20,
        "required" => false
      },
      %{"type" => "rating", "id" => "score", "label" => "Score", "scale" => 5, "required" => true}
    ]

    action = %{"id" => "submit", "label" => "Submit", "style" => "primary"}
    assert {:ok, _} = Validation.validate_card(card(blocks, [action]))
  end

  test "rejects image blocks until attachment access is extended" do
    image = %{"type" => "image", "attachment_id" => @a, "alt" => "diagram"}
    assert {:error, :invalid_payload} = Validation.validate_card(card([image]))
  end

  test "enforces scalar lengths, ids, audience bounds and responder subset" do
    assert {:error, :invalid_payload} =
             Validation.validate_card(%{card() | "card_id" => "bad id"})

    assert {:error, :invalid_payload} = Validation.validate_card(%{card() | "audience" => []})

    # An uppercase id would pass validation and then match no socket, so nobody would see the card.
    assert {:error, :invalid_payload} =
             Validation.validate_card(%{
               card()
               | "audience" => [String.upcase("aaaaaaaa-1111-4111-8111-111111111111")]
             })

    assert {:error, :invalid_payload} =
             Validation.validate_card(%{card() | "audience" => [@a], "responders" => [@b]})

    assert {:error, :invalid_payload} =
             Validation.validate_card(Map.put(card(), "title", String.duplicate("é", 121)))

    assert {:ok, _} =
             Validation.validate_card(Map.put(card(), "title", String.duplicate("é", 120)))
  end

  test "requires an action for inputs and unique block and action ids" do
    input = %{
      "type" => "short_text",
      "id" => "same",
      "label" => "Name",
      "max_length" => 10,
      "required" => true
    }

    action = %{"id" => "same", "label" => "Send", "style" => "primary"}
    assert {:error, :invalid_payload} = Validation.validate_card(card([input], []))
    assert {:error, :invalid_payload} = Validation.validate_card(card([input], [action]))
  end

  test "enforces the encoded card cap" do
    oversized = %{"type" => "code", "code" => String.duplicate("x", 12_288)}
    assert {:error, :invalid_payload} = Validation.validate_card(card([oversized]))
  end

  test "validates response values against their blocks" do
    blocks = [
      %{
        "type" => "choices",
        "id" => "choice",
        "options" => [%{"id" => "yes", "label" => "Yes"}, %{"id" => "no", "label" => "No"}],
        "multiple" => false,
        "required" => true
      },
      %{"type" => "rating", "id" => "score", "label" => "Score", "scale" => 5, "required" => true}
    ]

    action = %{"id" => "submit", "label" => "Submit", "style" => "primary"}
    {:ok, validated} = Validation.validate_card(card(blocks, [action]))

    card =
      Map.merge(validated, %{
        "sender_participant_id" => @b,
        "created_at" => "2026-11-29T12:00:00Z",
        "updated_at" => "2026-11-29T12:00:00Z"
      })

    assert :ok =
             Validation.validate_response_values(card, "submit", %{
               "choice" => ["yes"],
               "score" => 5
             })

    assert {:error, :invalid_payload} =
             Validation.validate_response_values(card, "missing", %{
               "choice" => ["yes"],
               "score" => 5
             })

    assert {:error, :invalid_payload} =
             Validation.validate_response_values(card, "submit", %{
               "choice" => ["yes", "no"],
               "score" => 5
             })

    assert {:error, :invalid_payload} =
             Validation.validate_response_values(card, "submit", %{
               "choice" => ["yes"],
               "score" => 6
             })

    assert {:error, :invalid_payload} =
             Validation.validate_response_values(card, "submit", %{
               "choice" => ["yes"],
               "score" => 5,
               "extra" => "x"
             })
  end
end
