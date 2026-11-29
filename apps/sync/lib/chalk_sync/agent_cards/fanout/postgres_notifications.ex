defmodule ChalkSync.AgentCards.Fanout.PostgresNotifications do
  @moduledoc "PostgreSQL committed agent-card notifications."
  @behaviour Postgrex.SimpleConnection

  alias ChalkSync.AgentCards.{Fanout, Repository}
  alias ChalkSync.Database
  alias ChalkSync.Stateholder.EpisodeKey
  alias Postgrex.SimpleConnection

  def child_spec(options), do: %{id: __MODULE__, start: {__MODULE__, :start_link, [options]}}

  def start_link(options) do
    {:ok, opts} = Database.connection_options(Keyword.fetch!(options, :url))

    SimpleConnection.start_link(
      __MODULE__,
      opts,
      Keyword.merge(opts,
        name: Keyword.get(options, :name, __MODULE__),
        auto_reconnect: true,
        sync_connect: Keyword.get(options, :sync_connect, false)
      )
    )
  end

  @impl true
  def init(opts), do: {:ok, opts}
  @impl true
  def handle_connect(opts), do: {:query, "LISTEN #{Fanout.channel()}", opts}
  @impl true
  def handle_result([%{command: :listen}], opts) do
    Fanout.resync_all()
    {:noreply, opts}
  end

  def handle_result(%Postgrex.Error{} = error, _opts), do: raise(error)
  @impl true
  def handle_disconnect(opts), do: {:noreply, opts}

  @impl true
  def notify(channel, payload, _opts) do
    if channel == Fanout.channel() do
      payload
      |> decode()
      |> deliver()
    end

    :ok
  end

  defp decode(payload) do
    case JSON.decode(payload) do
      {:ok,
       %{"tenant_id" => tenant, "space_id" => space, "episode_id" => episode, "kind" => kind} =
           decoded}
      when kind in ["card", "response", "private"] ->
        {%EpisodeKey{tenant_id: tenant, space_id: space, episode_id: episode}, decoded}

      _ ->
        nil
    end
  end

  defp deliver(nil), do: :ok

  defp deliver({episode, %{"kind" => "card"} = decoded}) do
    with {:ok, card} <- Repository.read_card(episode, decoded["card_id"]),
         true <- card["revision"] == decoded["revision"] do
      Fanout.deliver_card(Fanout, episode, card, decoded)
    end

    :ok
  end

  defp deliver({episode, %{"kind" => "private"} = decoded}) do
    case Repository.read_private_message(episode, decoded["message_id"]) do
      {:ok, message} -> Fanout.deliver_private(episode, message)
      _ -> :ok
    end

    :ok
  end

  defp deliver({episode, %{"kind" => "response"} = decoded}) do
    case Repository.read_response(
           episode,
           decoded["card_id"],
           decoded["revision"],
           decoded["responder_participant_id"]
         ) do
      {:ok, found} ->
        Fanout.deliver_response(episode, found.response, found.sender_participant_id)

      _ ->
        :ok
    end

    :ok
  end
end
