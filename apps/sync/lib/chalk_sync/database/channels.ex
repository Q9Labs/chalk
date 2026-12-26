defmodule ChalkSync.Database.Channels do
  @moduledoc "Every channel on which some part of Sync LISTENs, for the one connection that does it."

  alias ChalkSync.AgentCards.Fanout, as: AgentCards
  alias ChalkSync.Database.WorkWake
  alias ChalkSync.DocumentAnnotation
  alias ChalkSync.Fanout.PostgresNotifications
  alias ChalkSync.Presenting
  alias ChalkSync.ScreenAnnotation
  alias ChalkSync.WhiteboardV1

  @spec all() :: [String.t()]
  def all do
    PostgresNotifications.channels() ++
      WhiteboardV1.Fanout.channels() ++
      [AgentCards.channel(), Presenting.Fanout.channel(), WorkWake.channel()] ++
      ScreenAnnotation.Fanout.channels() ++
      ScreenAnnotation.Fanout.channels(DocumentAnnotation.fanout_options())
  end
end
