defmodule ChalkSync.AgentCards.Fanout.Notification do
  @moduledoc false

  @channel "chalk_agents"
  def channel, do: @channel

  def send(connection, episode, value) do
    payload =
      JSON.encode!(
        Map.merge(value, %{
          "tenant_id" => episode.tenant_id,
          "space_id" => episode.space_id,
          "episode_id" => episode.episode_id
        })
      )

    Postgrex.query!(connection, "select pg_notify($1,$2)", [@channel, payload])
    :ok
  end
end
