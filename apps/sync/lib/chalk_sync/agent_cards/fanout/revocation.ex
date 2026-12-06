defmodule ChalkSync.AgentCards.Fanout.Revocation do
  @moduledoc false

  def previously_visible?(
        %{"had_previous" => true, "previous_audience" => nil},
        card,
        participant
      ),
      do: card["sender_participant_id"] != participant

  def previously_visible?(
        %{"had_previous" => true, "previous_audience" => audience},
        _card,
        participant
      )
      when is_list(audience),
      do: participant in audience

  def previously_visible?(_notification, _card, _participant), do: false
end
