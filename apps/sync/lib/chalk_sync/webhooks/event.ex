defmodule ChalkSync.Webhooks.Event do
  @moduledoc false

  @api_version 1
  @max_body_bytes 256 * 1024
  @uuid_v4 ~r/\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z/

  @spec encode!(String.t(), String.t(), String.t(), DateTime.t(), map()) :: binary()
  def encode!(event_id, event_name, tenant_id, occurred_at, object)
      when event_name in [
             "participant.joined",
             "participant.left",
             "episode.ended",
             "focus.completed",
             "participant.focus_changed"
           ] do
    validate_uuid!(event_id, :event_id)
    validate_uuid!(tenant_id, :tenant_id)
    validate_datetime!(occurred_at, :occurred_at)
    object = normalize_object(event_name, object)
    validate_object!(event_name, object)

    body =
      IO.iodata_to_binary([
        ~s({"id":),
        JSON.encode!(event_id),
        ~s(,"event":),
        JSON.encode!(event_name),
        ~s(,"api_version":),
        Integer.to_string(@api_version),
        ~s(,"occurred_at":),
        JSON.encode!(timestamp(occurred_at)),
        ~s(,"tenant_id":),
        JSON.encode!(tenant_id),
        ~s(,"data":{"object":),
        encode_object(event_name, object),
        "}}"
      ])

    if byte_size(body) > @max_body_bytes,
      do: raise(ArgumentError, "webhook Event body exceeds 256 KiB")

    body
  end

  @spec normalize_timestamp!(DateTime.t()) :: DateTime.t()
  def normalize_timestamp!(%DateTime{} = value) do
    value |> DateTime.to_unix(:millisecond) |> DateTime.from_unix!(:millisecond)
  end

  def normalize_timestamp!(_value), do: invalid!(:timestamp)

  defp encode_object(event_name, object)
       when event_name in ["participant.joined", "participant.left"] do
    fields = [
      {"id", object.id},
      {"identity_id", object.identity_id},
      {"space_id", object.space_id},
      {"episode_id", object.episode_id},
      {"name", object.name},
      {"status", object.status},
      {"joined_at", nullable_timestamp(object.joined_at)},
      {"left_at", nullable_timestamp(object.left_at)}
    ]

    encode_fields(
      fields ++ if(Map.has_key?(object, :reason), do: [{"reason", object.reason}], else: [])
    )
  end

  defp encode_object("participant.focus_changed", object) do
    encode_fields([
      {"id", object.id},
      {"identity_id", object.identity_id},
      {"space_id", object.space_id},
      {"episode_id", object.episode_id},
      {"app_state", object.app_state},
      {"windowed", object.windowed},
      {"step_away_reason", object.step_away_reason},
      {"other_tabs_allowed", object.other_tabs_allowed},
      {"since", nullable_timestamp(object.since)}
    ])
  end

  defp encode_object(event_name, object)
       when event_name in ["episode.ended", "focus.completed"] do
    encode_fields([
      {"id", object.id},
      {"space_id", object.space_id},
      {"status", object.status},
      {"started_at", nullable_timestamp(object.started_at)},
      {"ended_at", nullable_timestamp(object.ended_at)},
      {"created_at", timestamp(object.created_at)},
      {"updated_at", timestamp(object.updated_at)}
    ])
  end

  # TRIPWIRE(owner=sync, by=2027-02-13): delete once every ended Episode has started_at; check with a count of
  # ended Episodes whose started_at is null.
  # Legacy Episodes can lack started_at. Match the API snapshot fallback while
  # retaining the webhook contract's non-null timestamp.
  defp normalize_object(event_name, %{started_at: nil, created_at: created_at} = object)
       when event_name in ["episode.ended", "focus.completed"],
       do: %{object | started_at: created_at}

  defp normalize_object(_event_name, object), do: object

  defp validate_object!(event_name, object)
       when event_name in ["participant.joined", "participant.left"] and is_map(object) do
    validate_uuid!(Map.get(object, :id), :participant_id)
    validate_nullable_uuid!(Map.get(object, :identity_id), :identity_id)
    validate_uuid!(Map.get(object, :space_id), :space_id)
    validate_uuid!(Map.get(object, :episode_id), :episode_id)

    unless is_nil(Map.get(object, :name)) or is_binary(Map.get(object, :name)),
      do: invalid!(:name)

    validate_datetime!(Map.get(object, :joined_at), :joined_at)

    case {event_name, Map.get(object, :status), Map.get(object, :left_at)} do
      {"participant.joined", "active", nil} -> :ok
      {"participant.left", "left", %DateTime{}} -> :ok
      _ -> invalid!(:participant_snapshot)
    end
  end

  defp validate_object!("participant.focus_changed", object) when is_map(object) do
    validate_uuid!(Map.get(object, :id), :participant_id)
    validate_nullable_uuid!(Map.get(object, :identity_id), :identity_id)
    validate_uuid!(Map.get(object, :space_id), :space_id)
    validate_uuid!(Map.get(object, :episode_id), :episode_id)

    unless Map.get(object, :app_state) in ["active", "inactive", "background"] and
             is_boolean(Map.get(object, :windowed)) and
             Map.get(object, :step_away_reason) in [nil, "reading", "notes", "break"] and
             is_boolean(Map.get(object, :other_tabs_allowed)),
           do: invalid!(:focus_state)

    validate_datetime!(Map.get(object, :since), :since)
  end

  defp validate_object!(event_name, object)
       when event_name in ["episode.ended", "focus.completed"] and is_map(object) do
    validate_uuid!(Map.get(object, :id), :episode_id)
    validate_uuid!(Map.get(object, :space_id), :space_id)

    unless Map.get(object, :status) == "ended", do: invalid!(:episode_status)

    Enum.each([:started_at, :ended_at, :created_at, :updated_at], fn field ->
      validate_datetime!(Map.get(object, field), field)
    end)
  end

  defp validate_object!(_event_name, _object), do: invalid!(:object)

  defp validate_uuid!(value, _field) when is_binary(value) do
    if Regex.match?(@uuid_v4, value), do: :ok, else: invalid!(:uuid)
  end

  defp validate_uuid!(_value, _field), do: invalid!(:uuid)
  defp validate_nullable_uuid!(nil, _field), do: :ok
  defp validate_nullable_uuid!(value, field), do: validate_uuid!(value, field)
  defp validate_datetime!(%DateTime{}, _field), do: :ok
  defp validate_datetime!(_value, field), do: invalid!(field)

  defp invalid!(field), do: raise(ArgumentError, "invalid webhook Event #{field}")

  defp encode_fields(fields) do
    members =
      Enum.map(fields, fn {key, value} -> [JSON.encode!(key), ":", JSON.encode!(value)] end)

    IO.iodata_to_binary(["{", Enum.intersperse(members, ","), "}"])
  end

  defp nullable_timestamp(nil), do: nil
  defp nullable_timestamp(value), do: timestamp(value)

  defp timestamp(%DateTime{} = value) do
    truncated = normalize_timestamp!(value)
    milliseconds = truncated.microsecond |> elem(0) |> div(1_000)

    Calendar.strftime(truncated, "%Y-%m-%dT%H:%M:%S") <>
      "." <> String.pad_leading(Integer.to_string(milliseconds), 3, "0") <> "Z"
  end
end
