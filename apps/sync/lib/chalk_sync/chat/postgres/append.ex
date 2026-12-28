defmodule ChalkSync.Chat.Postgres.Append do
  @moduledoc """
  Appends a chat message in one trip to the database, where `sync_chat_append` checks, saves and announces it.
  """

  alias ChalkSync.Chat.Postgres.Store
  alias ChalkSync.Chat.Repository.Message
  alias ChalkSync.Chat.Repository.SQL
  alias ChalkSync.Database
  alias ChalkSync.Database.TransactionSettings

  # One person may send 30 messages in 10 seconds and hold at most 4% of a Space stream's
  # 250,000 messages and 2 GiB, however many times they rejoin.
  @person_limits %{
    window_messages: 30,
    window_ms: 10_000,
    messages: 10_000,
    bytes: 64 * 1024 * 1024
  }

  @refusals Map.new(
              [
                :client_message_id_conflict,
                :participant_stale,
                :episode_ended,
                :capability_denied,
                :rate_limited,
                :overloaded,
                :attachment_not_found,
                :attachment_not_ready,
                :attachment_already_claimed
              ],
              &{Atom.to_string(&1), &1}
            )

  @doc "What the database answered, or `:unknown` when no answer came: the message may be saved or not."
  def append(identity, input, fingerprint) do
    options = [
      timeout: TransactionSettings.transaction_timeout_ms(),
      cache_statement: "chat_append"
    ]

    params = params(identity, input, fingerprint)

    case Postgrex.query(Database.connection(identity.episode), SQL.append(), params, options) do
      {:ok, %{rows: [["committed", frame, head, floor]]}} ->
        message = Message.from_wire(frame)
        {:ok, %{outcome: :committed, message: message, head: Store.head(head, floor)}}

      # The original is read back like after a lost answer.
      {:ok, %{rows: [["duplicate" | _]]}} ->
        :unknown

      {:ok, %{rows: [[refusal | _]]}} ->
        {:error, Map.fetch!(@refusals, refusal)}

      {:error, _reason} ->
        :unknown
    end
  end

  defp params(identity, input, fingerprint) do
    Store.episode_params(identity.episode) ++
      [
        Store.uuid(identity.participant_id),
        identity.participant_generation,
        input.client_message_id,
        fingerprint,
        input.text,
        Enum.map(input.attachment_ids, &Store.uuid/1),
        @person_limits.window_ms,
        @person_limits.window_messages,
        @person_limits.messages,
        @person_limits.bytes
      ]
  end

  def resolve_uncertain_append(identity, client_message_id, fingerprint) do
    Database.guard(
      fn ->
        connection = Database.alternate_connection(identity.episode)

        case Store.select_idempotent(connection, identity, client_message_id) do
          {message, ^fingerprint} -> {:ok, %{outcome: :duplicate, message: message}}
          {_message, _other_fingerprint} -> {:error, :client_message_id_conflict}
          nil -> {:error, :dependency_unavailable}
        end
      end,
      {:error, :dependency_unavailable}
    )
  end
end
