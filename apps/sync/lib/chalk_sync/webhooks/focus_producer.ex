defmodule ChalkSync.Webhooks.FocusProducer do
  @moduledoc false

  alias ChalkSync.Database
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.UUID
  alias ChalkSync.Webhooks.Producer

  @spec produce(EpisodeKey.t(), map(), String.t() | nil) :: :ok | :error
  def produce(%EpisodeKey{} = episode, object, transition_key \\ nil) do
    Database.guard(
      fn ->
        case Postgrex.transaction(Database.connection(episode), fn connection ->
               since_ms = DateTime.to_unix(object.since, :millisecond)

               transition_key =
                 transition_key ||
                   "focus_changed:#{object.id}:#{since_ms}:#{object.app_state}:#{inspect(object.windowed)}:#{object.step_away_reason || "none"}:#{inspect(object.other_tabs_allowed)}"

               Producer.produce_source(
                 connection,
                 episode,
                 %{
                   transition_key: transition_key,
                   event_name: "participant.focus_changed",
                   journey_id: UUID.generate(),
                   parent_journey_event_id: nil,
                   producing_trace_id: nil,
                   producing_span_id: nil
                 },
                 object
               )
             end) do
          {:ok, :ok} -> :ok
          {:error, _reason} -> :error
        end
      end,
      :error
    )
  end
end
