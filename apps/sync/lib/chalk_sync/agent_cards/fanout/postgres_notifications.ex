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
        sync_connect: false
      )
    )
  end

  @impl true
  def init(opts), do: {:ok, opts}
  @impl true
  def handle_connect(opts), do: {:query, "LISTEN #{Fanout.channel()}", opts}
  @impl true
  def handle_result([%{command: :listen}], opts), do: {:noreply, opts}
  def handle_result(%Postgrex.Error{} = error, _opts), do: raise(error)
  @impl true
  def handle_disconnect(opts), do: {:noreply, opts}

  @impl true
  def notify(channel, payload, _opts) do
    true = channel == Fanout.channel()

    with {:ok, decoded} <- JSON.decode(payload),
         %{"tenant_id" => tenant, "episode_id" => episode_id, "kind" => kind} <- decoded do
      episode = %EpisodeKey{tenant_id: tenant, space_id: tenant, episode_id: episode_id}

      # credo:disable-for-next-line Credo.Check.Refactor.Nesting - the notification boundary validates shape before loading
      case kind do
        "card" ->
          with {:ok, card} <- Repository.read_card(episode, decoded["card_id"]),
               true <- card["revision"] == decoded["revision"],
               do: Fanout.deliver_card(episode, card)

        "response" ->
          with {:ok, found} <-
                 Repository.read_response(
                   episode,
                   decoded["card_id"],
                   decoded["revision"],
                   decoded["responder_participant_id"]
                 ),
               do: Fanout.deliver_response(episode, found.response, found.sender_participant_id)
      end
    end

    :ok
  end
end
