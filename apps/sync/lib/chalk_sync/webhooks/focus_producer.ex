defmodule ChalkSync.Webhooks.FocusProducer do
  @moduledoc false

  alias ChalkSync.Database
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.UUID
  alias ChalkSync.Webhooks.Producer

  @spec produce(EpisodeKey.t(), map(), String.t() | nil) ::
          :inserted | :duplicate | :unmatched | :error
  def produce(%EpisodeKey{} = episode, object, transition_key \\ nil) do
    Database.guard(fn -> run_produce(episode, object, transition_key) end, :error)
  end

  defp run_produce(episode, object, transition_key) do
    case Postgrex.transaction(Database.connection(episode), fn connection ->
           produce_in_transaction(connection, episode, object, transition_key)
         end) do
      {:ok, status} -> status
      {:error, _reason} -> :error
    end
  end

  defp produce_in_transaction(connection, episode, object, transition_key) do
    since_ms = DateTime.to_unix(object.since, :millisecond)
    journey_id = UUID.generate()

    transition_key =
      transition_key ||
        "focus_changed:#{object.id}:#{since_ms}:#{object.app_state}:#{inspect(object.windowed)}:#{object.step_away_reason || "none"}:#{inspect(object.other_tabs_allowed)}"

    Producer.produce_source(
      connection,
      episode,
      %{
        transition_key: transition_key,
        event_name: "participant.focus_changed",
        journey_id: journey_id,
        parent_journey_event_id: nil,
        producing_trace_id: nil,
        producing_span_id: nil
      },
      object
    )

    production_status(connection, episode, transition_key, journey_id)
  end

  defp production_status(connection, episode, transition_key, journey_id) do
    expected = UUID.dump!(journey_id)

    case Postgrex.query!(
           connection,
           "select journey_id from webhook_events where tenant_id=$1 and semantic_transition_key=$2 and api_version=1",
           [UUID.dump!(episode.tenant_id), transition_key]
         ).rows do
      [[^expected]] -> :inserted
      [[_preexisting]] -> :duplicate
      [] -> :unmatched
    end
  end
end
