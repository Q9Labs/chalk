defmodule ChalkSync.Webhooks.FocusProducer do
  @moduledoc false

  alias ChalkSync.Database
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.UUID
  alias ChalkSync.Webhooks.Producer

  @spec produce(EpisodeKey.t(), map()) :: :ok
  def produce(%EpisodeKey{} = episode, object) do
    Database.guard(
      fn ->
        Postgrex.transaction(Database.connection(episode), fn connection ->
          since_ms = DateTime.to_unix(object.since, :millisecond)

          Producer.produce_source(
            connection,
            episode,
            %{
              transition_key:
                "focus_changed:#{object.id}:#{since_ms}:#{object.app_state}:#{inspect(object.windowed)}:#{object.step_away_reason || "none"}:#{inspect(object.other_tabs_allowed)}",
              event_name: "participant.focus_changed",
              journey_id: UUID.generate(),
              parent_journey_event_id: nil,
              producing_trace_id: nil,
              producing_span_id: nil
            },
            object
          )
        end)

        :ok
      end,
      :ok
    )
  end
end
