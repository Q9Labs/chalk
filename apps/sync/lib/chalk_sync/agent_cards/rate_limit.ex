defmodule ChalkSync.AgentCards.RateLimit do
  @moduledoc "Bounded node-local rate admission for agent card sends and responses."
  use GenServer
  alias ChalkSync.Stateholder.Identity

  def start_link(options \\ []),
    do: GenServer.start_link(__MODULE__, options, name: Keyword.get(options, :name, __MODULE__))

  def admit_send(server \\ __MODULE__, %Identity{} = identity),
    do: admit(server, {:send, key(identity)})

  def admit_response(server \\ __MODULE__, %Identity{} = identity),
    do: admit(server, {:response, key(identity)})

  def admit_private(server \\ __MODULE__, %Identity{} = identity),
    do: admit(server, {:private, key(identity)})

  defp admit(server, actor) do
    GenServer.call(server, {:admit, actor, System.monotonic_time(:millisecond)}, 1_000)
  catch
    :exit, _ -> {:error, :dependency_unavailable}
  end

  @impl true
  def init(_options), do: {:ok, %{actors: %{}}}

  @impl true
  def handle_call({:admit, actor, now}, _from, state) do
    cutoff = now - 10_000

    actors =
      Map.new(state.actors, fn {key, times} -> {key, Enum.filter(times, &(&1 > cutoff))} end)
      |> Map.reject(fn {_key, times} -> times == [] end)

    times = Map.get(actors, actor, [])

    cond do
      length(times) >= limit(actor) ->
        {:reply, {:error, :rate_limited}, %{state | actors: Map.put(actors, actor, times)}}

      times == [] and map_size(actors) >= 4_096 ->
        {:reply, {:error, :dependency_unavailable}, %{state | actors: actors}}

      true ->
        {:reply, :ok, %{state | actors: Map.put(actors, actor, times ++ [now])}}
    end
  end

  defp limit({:private, _key}), do: 20
  defp limit(_actor), do: 10

  defp key(identity),
    do:
      {identity.episode.tenant_id, identity.episode.episode_id, identity.participant_id,
       identity.participant_generation}
end
